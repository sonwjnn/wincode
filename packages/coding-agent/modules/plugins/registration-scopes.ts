import {
	getErrorMessage,
	isNonEmptyString,
	omitUndefined,
} from "@wincode/utils";
import type {
	PluginCommandRegistration,
	PluginInputSchema,
	PluginRegistrationAPI,
	PluginToolRegistration,
	PluginToolRegistrationAPI,
} from "./public";
import { validatePluginCommand, validatePluginTool } from "./registration";
import type {
	PluginCommand,
	PluginCommandDescriptor,
	PluginTool,
	PluginToolDescriptor,
} from "./types";

export type PluginRegistrationOwner = Readonly<{
	id: string;
	sourcePath: string;
}>;

/** A rejected registration call, as opposed to a failure of the Plugin's own code. */
export class PluginRegistrationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PluginRegistrationError";
	}
}

/**
 * One open Registration Scope. Nothing registered through `api` is visible to
 * the Agent or another Plugin until `publish`. Both `publish` and `discard`
 * close the scope, after which `api` throws.
 */
export type PluginRegistrationScope<API> = Readonly<{
	api: API;
	discard: () => void;
	publish: () => void;
}>;

/** The Registration Scopes of one Agent Turn, dropped when the Turn's tools are resolved. */
export type PluginTurnRegistrations = Readonly<{
	open: (
		owner: PluginRegistrationOwner
	) => PluginRegistrationScope<PluginToolRegistrationAPI>;
	tools: (pluginId: string) => readonly PluginToolDescriptor[];
}>;

export type PluginRegistrations = Readonly<{
	/** Adds an already loaded Plugin's factory registrations without validating them again. */
	adopt: (
		plugin: PluginRegistrationOwner &
			Readonly<{
				commands: readonly PluginCommandDescriptor[];
				tools: readonly PluginToolDescriptor[];
			}>
	) => void;
	beginTurn: (sessionId: string) => PluginTurnRegistrations;
	closeSession: (sessionId: string) => void;
	/** The Plugin's effective commands; empty while the Plugin is disabled. */
	commands: (
		pluginId: string,
		sessionId?: string
	) => readonly PluginCommandDescriptor[];
	openFactory: (
		owner: PluginRegistrationOwner
	) => PluginRegistrationScope<PluginRegistrationAPI>;
	openSession: (
		owner: PluginRegistrationOwner,
		sessionId: string
	) => PluginRegistrationScope<PluginRegistrationAPI>;
	/** The Plugin's effective tools; empty while the Plugin is disabled. */
	tools: (
		pluginId: string,
		sessionId?: string
	) => readonly PluginToolDescriptor[];
}>;

export type PluginRegistrationsInput = Readonly<{
	/** User-owned names: a colliding Plugin Command is skipped, not rejected. */
	customCommandNames?: readonly string[];
	/** A disabled Plugin contributes nothing and holds no names. */
	isEnabled?: (pluginId: string, sessionId?: string) => boolean;
	report: (
		owner: PluginRegistrationOwner,
		message: string,
		severity: "error" | "warning"
	) => void;
	reservedCommandNames?: readonly string[];
	reservedToolNames?: readonly string[];
}>;

/** One Plugin's registrations in one scope. Keys are unique only within that Plugin. */
type Layer = Readonly<{
	commands: Map<string, PluginCommandDescriptor>;
	maskedTools: Set<string>;
	tools: Map<string, PluginToolDescriptor>;
}>;

type LayersByPlugin = Map<string, Layer>;

const createLayer = (): Layer => ({
	commands: new Map(),
	maskedTools: new Set(),
	tools: new Map(),
});

const commandKey = (name: string): string => name.toLowerCase();

const publicToolName = (pluginId: string, tool: PluginTool): string =>
	tool.modelName ?? `plugin_${pluginId}_${tool.name}`;

const describeTool = (
	owner: PluginRegistrationOwner,
	tool: PluginTool
): PluginToolDescriptor =>
	Object.freeze({
		description: tool.description,
		...omitUndefined({ executionMode: tool.executionMode }),
		...(tool.exclusiveInBatch === true ? { exclusiveInBatch: true } : {}),
		handler: tool.handler,
		inputSchema: tool.inputSchema,
		localName: tool.name,
		name: publicToolName(owner.id, tool),
		...omitUndefined({
			ownsRowShell: tool.ownsRowShell,
			renderCall: tool.renderCall,
			renderResult: tool.renderResult,
		}),
		pluginId: owner.id,
		sourcePath: owner.sourcePath,
	});

const describeCommand = (
	owner: PluginRegistrationOwner,
	command: PluginCommand
): PluginCommandDescriptor =>
	Object.freeze({
		description: command.description,
		...omitUndefined({
			getArgumentCompletions: command.getArgumentCompletions,
			handler: command.handler,
		}),
		name: command.name,
		...omitUndefined({ statusPanelId: command.statusPanelId }),
		pluginId: owner.id,
		sourcePath: owner.sourcePath,
		value: `/${command.name}`,
	});

/**
 * Applies layers outermost first, so a narrower scope overrides or masks a
 * wider one. A layer's mask hides only wider registrations, never its own tools.
 */
const effectiveTools = (
	layers: readonly Layer[]
): readonly PluginToolDescriptor[] => {
	const tools = new Map<string, PluginToolDescriptor>();
	for (const layer of layers) {
		for (const localName of layer.maskedTools) {
			tools.delete(localName);
		}
		for (const [localName, tool] of layer.tools) {
			tools.set(localName, tool);
		}
	}
	return [...tools.values()];
};

const effectiveCommands = (
	layers: readonly Layer[]
): readonly PluginCommandDescriptor[] => [
	...new Map(layers.flatMap(({ commands }) => [...commands])).values(),
];

/**
 * Owns the names, overrides and Tool Masks of every Plugin Tool and Plugin
 * Command across factory, Session and Turn scopes. The caller runs Plugin hooks
 * and decides whether a failed hook publishes or discards its scope.
 */
export const createPluginRegistrations = ({
	customCommandNames = [],
	isEnabled = () => true,
	report,
	reservedCommandNames = [],
	reservedToolNames = [],
}: PluginRegistrationsInput): PluginRegistrations => {
	const customCommands = new Set(customCommandNames.map(commandKey));
	const reservedCommands = new Set(reservedCommandNames.map(commandKey));
	const reservedTools = new Set(reservedToolNames);
	const factoryLayers: LayersByPlugin = new Map();
	const sessionLayers = new Map<string, LayersByPlugin>();

	const layersFor = (
		pluginId: string,
		scopes: readonly LayersByPlugin[]
	): readonly Layer[] => scopes.flatMap((scope) => scope.get(pluginId) ?? []);
	const scopesFor = (sessionId?: string): readonly LayersByPlugin[] => {
		const session =
			sessionId === undefined ? undefined : sessionLayers.get(sessionId);
		return session === undefined ? [factoryLayers] : [factoryLayers, session];
	};
	/**
	 * Finds the other enabled Plugin holding a name. Every published layer
	 * counts, so masking or overriding a registration does not release its name.
	 */
	const findOtherOwner = (
		owner: PluginRegistrationOwner,
		scopes: readonly LayersByPlugin[],
		sessionId: string | undefined,
		holdsName: (layer: Layer) => boolean
	): string | undefined => {
		for (const scope of scopes) {
			for (const [pluginId, layer] of scope) {
				if (
					pluginId !== owner.id &&
					isEnabled(pluginId, sessionId) &&
					holdsName(layer)
				) {
					return pluginId;
				}
			}
		}
	};

	const openScope = (
		owner: PluginRegistrationOwner,
		target: LayersByPlugin,
		outerScopes: readonly LayersByPlugin[],
		sessionId?: string
	): PluginRegistrationScope<PluginRegistrationAPI> => {
		const layer = createLayer();
		let open = true;
		const attempt = (kind: "Command" | "Tool", register: () => void): void => {
			if (!open) {
				throw new PluginRegistrationError("Plugin registration is closed.");
			}
			try {
				register();
			} catch (error) {
				const message = getErrorMessage(error, String(error));
				report(
					owner,
					`Plugin ${kind} registration failed: ${message}`,
					"error"
				);
				throw new PluginRegistrationError(message);
			}
		};
		const registerTool = <Schema extends PluginInputSchema>(
			candidate: PluginToolRegistration<Schema>
		): void =>
			attempt("Tool", () => {
				const tool = describeTool(owner, validatePluginTool(candidate));
				if (
					reservedTools.has(tool.name) ||
					findOtherOwner(
						owner,
						[...outerScopes, target],
						sessionId,
						({ tools }) =>
							[...tools.values()].some(({ name }) => name === tool.name)
					) !== undefined
				) {
					throw new Error(
						`Plugin Tool name '${tool.name}' is owned by another capability.`
					);
				}
				const duplicate = effectiveTools([
					...layersFor(owner.id, outerScopes),
					layer,
				]).find(
					({ localName, name }) =>
						name === tool.name && localName !== tool.localName
				);
				if (duplicate !== undefined) {
					throw new Error(
						`Plugin Tool name '${tool.name}' is already registered by local Tool '${duplicate.localName}' in this Plugin.`
					);
				}
				layer.tools.set(tool.localName, tool);
			});
		const unregisterTool = (name: string): void =>
			attempt("Tool", () => {
				if (!isNonEmptyString(name)) {
					throw new Error("Plugin Tool name must be a non-empty string.");
				}
				layer.tools.delete(name);
				layer.maskedTools.add(name);
			});
		const registerCommand = (candidate: PluginCommandRegistration): void =>
			attempt("Command", () => {
				const command = describeCommand(
					owner,
					validatePluginCommand(candidate)
				);
				const key = commandKey(command.name);
				if (customCommands.has(key)) {
					report(
						owner,
						`Plugin Command '${command.value}' was skipped because a custom command uses the same name.`,
						"warning"
					);
					return;
				}
				if (reservedCommands.has(key)) {
					throw new Error(
						`Plugin Command '${command.value}' collides with an active command.`
					);
				}
				const otherOwner = findOtherOwner(
					owner,
					[...outerScopes, target],
					sessionId,
					({ commands }) => commands.has(key)
				);
				if (otherOwner !== undefined) {
					throw new Error(
						`Plugin Command '${command.value}' collides with an active command owned by Plugin '${otherOwner}'.`
					);
				}
				layer.commands.set(key, command);
			});
		return Object.freeze({
			api: Object.freeze({ registerCommand, registerTool, unregisterTool }),
			discard: () => {
				open = false;
			},
			publish: () => {
				if (open) {
					open = false;
					target.set(owner.id, layer);
				}
			},
		});
	};

	return Object.freeze({
		adopt({ commands, id, tools }) {
			factoryLayers.set(id, {
				commands: new Map(
					commands.map((command) => [commandKey(command.name), command])
				),
				maskedTools: new Set(),
				tools: new Map(tools.map((tool) => [tool.localName, tool])),
			});
		},
		beginTurn(sessionId) {
			const turnLayers: LayersByPlugin = new Map();
			return Object.freeze({
				open(owner: PluginRegistrationOwner) {
					const { api, discard, publish } = openScope(
						owner,
						turnLayers,
						scopesFor(sessionId),
						sessionId
					);
					return Object.freeze({
						api: Object.freeze({
							registerTool: api.registerTool,
							unregisterTool: api.unregisterTool,
						}),
						discard,
						publish,
					});
				},
				tools: (pluginId: string) =>
					isEnabled(pluginId, sessionId)
						? effectiveTools(
								layersFor(pluginId, [...scopesFor(sessionId), turnLayers])
							)
						: [],
			});
		},
		closeSession(sessionId) {
			sessionLayers.delete(sessionId);
		},
		commands: (pluginId, sessionId) =>
			isEnabled(pluginId, sessionId)
				? effectiveCommands(layersFor(pluginId, scopesFor(sessionId)))
				: [],
		openFactory: (owner) => openScope(owner, factoryLayers, []),
		openSession(owner, sessionId) {
			let session = sessionLayers.get(sessionId);
			if (session === undefined) {
				session = new Map();
				sessionLayers.set(sessionId, session);
			}
			return openScope(owner, session, [factoryLayers], sessionId);
		},
		tools: (pluginId, sessionId) =>
			isEnabled(pluginId, sessionId)
				? effectiveTools(layersFor(pluginId, scopesFor(sessionId)))
				: [],
	});
};
