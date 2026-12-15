import { getErrorMessage, logger } from "@wincode/utils";
import type { ExecutionMode } from "../../../shared/execution-mode";
import type {
	PluginUI,
	PluginUIContributionResult,
	PluginUIPromptContext,
	PluginUIPromptKind,
} from "../public";
import { normalizeAutocompleteTriggerCharacters } from "./plugin-autocomplete";
import { unsupportedPluginUI } from "./plugin-ui-default";
import type {
	PluginUIHandle,
	PluginUIHostBinding,
} from "./plugin-ui-host-contract";

export type PluginUIInvocation = "command" | "event";

export type PluginUIShortcut = Readonly<{
	run: (ui: PluginUI) => void;
	shortcut: string;
}>;

type PluginSessionUIDependencies = Readonly<{
	/** Returns the Session when the Plugin may use UI in it, otherwise undefined. */
	getSession: (
		pluginId: string,
		sessionId: string
	) => Readonly<{ executionMode?: ExecutionMode }> | undefined;
	onPromptEnd: (context: PluginUIPromptContext) => void;
	onPromptStart: (context: PluginUIPromptContext) => void;
	onShortcutRegistrationFailure: (pluginId: string, error: unknown) => void;
}>;

/**
 * Owns Plugin UI for the life of each Plugin Session. A Plugin keeps one `ui`
 * object however often the Session view closes and reopens: its contributions
 * are held here and shown again whenever a host is bound.
 */
export type PluginSessionUI = Readonly<{
	/** Registers shortcuts on the bound host now, and on every later one. */
	activateShortcuts: (
		pluginId: string,
		sessionId: string,
		shortcuts: readonly PluginUIShortcut[]
	) => void;
	/** Shows the Session on a host. The returned function takes it off again. */
	bind: (sessionId: string, host: PluginUIHostBinding) => () => void;
	/**
	 * Ends every Session and clears these Plugins from every host. Hosts stay
	 * bound, because a failed reload starts the same runtime again.
	 */
	close: (pluginIds: readonly string[]) => void;
	/** Ends one Session's UI. Its host stays bound for a restarted Session. */
	closeSession: (sessionId: string) => void;
	/** Ends one Plugin's UI in one Session, or everywhere without a Session. */
	release: (pluginId: string, sessionId?: string) => void;
	ui: (
		pluginId: string,
		sessionId: string,
		invocation?: PluginUIInvocation
	) => PluginUI;
}>;

type Contribution = Readonly<{
	/** Set for a clear made without a host: it applies to the next host only. */
	once?: true;
	pluginId: string;
	show: (ui: PluginUI) => PluginUIContributionResult | undefined;
}>;

type ExclusiveSurface = "editor" | "footer" | "header";

type PluginSession = {
	closed: boolean;
	readonly executionMode: ExecutionMode | undefined;
	readonly handles: Map<PluginUIInvocation, PluginUIHandle>;
	readonly pluginId: string;
	prompts: { readonly context: PluginUIPromptContext; count: number } | null;
	removeShortcuts: () => void;
	readonly sessionId: string;
	shortcuts: readonly PluginUIShortcut[];
	uis: Readonly<Record<PluginUIInvocation, PluginUI>>;
};

type SessionUI = Readonly<{
	/** In the order made. Symbol keys are registrations, which never replace each other. */
	contributions: Map<string | symbol, Contribution>;
	plugins: Map<string, PluginSession>;
}>;

const CONTRIBUTION_SUCCESS: PluginUIContributionResult = Object.freeze({
	success: true,
});

const noop = (): void => undefined;

/** UI cleanup must not block Session or Plugin shutdown. */
const ignoreFailure = (cleanup: () => void): void => {
	try {
		cleanup();
	} catch {
		// The host already lost this UI; there is nothing left to release.
	}
};

const slotKey = (...parts: readonly string[]): string => JSON.stringify(parts);

const warnNotShown = (
	sessionId: string,
	pluginId: string,
	reason: string
): void => {
	void logger.warn("Plugin UI contribution could not be shown", {
		operation: "plugin.ui.bind",
		pluginId,
		reason,
		sessionId,
	});
};

const supportsInteractiveUI = (
	executionMode: ExecutionMode | undefined
): boolean => executionMode === undefined || executionMode === "interactive";

export const createPluginSessionUI = ({
	getSession,
	onPromptEnd,
	onPromptStart,
	onShortcutRegistrationFailure,
}: PluginSessionUIDependencies): PluginSessionUI => {
	const sessions = new Map<string, SessionUI>();
	const boundHosts = new Map<string, Readonly<{ host: PluginUIHostBinding }>>();
	// Host chrome outlives a Session view, but this registry must not retain an unmounted host.
	const knownHosts = new Set<WeakRef<PluginUIHostBinding>>();

	const getKnownHosts = (): readonly PluginUIHostBinding[] => {
		const hosts: PluginUIHostBinding[] = [];
		for (const reference of knownHosts) {
			const host = reference.deref();
			if (host === undefined) {
				knownHosts.delete(reference);
			} else {
				hosts.push(host);
			}
		}
		return hosts;
	};

	const beginPrompt = (
		session: PluginSession,
		kind: PluginUIPromptKind,
		title: string
	): (() => void) => {
		if (session.prompts === null) {
			const context: PluginUIPromptContext = Object.freeze({
				...(session.executionMode === undefined
					? {}
					: { executionMode: session.executionMode }),
				kind,
				pluginId: session.pluginId,
				reason: "ui_prompt",
				sessionId: session.sessionId,
				title,
			});
			session.prompts = { context, count: 0 };
			onPromptStart(context);
		}
		const prompts = session.prompts;
		prompts.count += 1;
		let ended = false;
		return () => {
			if (ended) {
				return;
			}
			ended = true;
			prompts.count -= 1;
			if (prompts.count === 0) {
				session.prompts = null;
				onPromptEnd(prompts.context);
			}
		};
	};

	const getHostUI = (
		session: PluginSession,
		invocation: PluginUIInvocation = "event"
	): PluginUI | undefined => {
		const bound = boundHosts.get(session.sessionId);
		if (session.closed || bound === undefined) {
			return;
		}
		let handle = session.handles.get(invocation);
		if (handle === undefined) {
			handle = bound.host.create(
				{ pluginId: session.pluginId, sessionId: session.sessionId },
				(kind, title) => beginPrompt(session, kind, title),
				invocation
			);
			session.handles.set(invocation, handle);
		}
		return handle.ui;
	};

	const registerShortcuts = (session: PluginSession): void => {
		const bound = boundHosts.get(session.sessionId);
		const registerShortcut = bound?.host.registerShortcut;
		if (
			registerShortcut === undefined ||
			session.shortcuts.length === 0 ||
			!supportsInteractiveUI(session.executionMode)
		) {
			return;
		}
		const unsubscribers: (() => void)[] = [];
		const unsubscribeAll = (): void => {
			for (const unsubscribe of unsubscribers.splice(0)) {
				unsubscribe();
			}
		};
		try {
			for (const { run, shortcut } of session.shortcuts) {
				unsubscribers.push(
					registerShortcut(
						{ pluginId: session.pluginId, sessionId: session.sessionId },
						shortcut,
						() => {
							// A host may still deliver a key it queued before this view ended.
							if (
								!session.closed &&
								boundHosts.get(session.sessionId) === bound
							) {
								run(session.uis.event);
							}
						}
					)
				);
			}
			session.removeShortcuts = unsubscribeAll;
		} catch (error) {
			unsubscribeAll();
			onShortcutRegistrationFailure(session.pluginId, error);
		}
	};

	/** Takes one Plugin off its host. What it contributed is still held. */
	const detach = (session: PluginSession): void => {
		ignoreFailure(session.removeShortcuts);
		session.removeShortcuts = noop;
		for (const handle of session.handles.values()) {
			ignoreFailure(handle.close);
		}
		session.handles.clear();
	};

	const end = (session: PluginSession): void => {
		// Closed first, so an abort handler cannot add UI while it is removed.
		session.closed = true;
		detach(session);
	};

	const showContributions = (
		sessionId: string,
		{ contributions, plugins }: SessionUI
	): void => {
		for (const [key, contribution] of [...contributions]) {
			const { once, pluginId, show } = contribution;
			const session = plugins.get(pluginId);
			const hostUI = session === undefined ? undefined : getHostUI(session);
			if (hostUI === undefined) {
				continue;
			}
			if (once) {
				contributions.delete(key);
			}
			try {
				const result = show(hostUI);
				if (result?.success === false && !once) {
					warnNotShown(
						sessionId,
						pluginId,
						`Another Plugin owns the ${result.surface}.`
					);
				}
			} catch (error) {
				warnNotShown(
					sessionId,
					pluginId,
					getErrorMessage(error, String(error))
				);
			}
		}
	};

	const createUI = (
		session: PluginSession,
		contributions: SessionUI["contributions"]
	): PluginUI => {
		const { pluginId } = session;
		const host = (): PluginUI => getHostUI(session) ?? unsupportedPluginUI;

		const hold = (key: string | symbol, show: Contribution["show"]): void => {
			contributions.set(key, { pluginId, show });
		};

		/**
		 * Forgets a held value, but only for the Plugin that set it. Header, footer
		 * and title stay on the host between views, so without a host the clear
		 * itself is held until the next one.
		 */
		const forget = (
			key: string,
			show: Contribution["show"],
			staysOnHost: boolean
		): void => {
			if (contributions.get(key)?.pluginId !== pluginId) {
				return;
			}
			contributions.delete(key);
			if (staysOnHost && getHostUI(session) === undefined) {
				contributions.set(slotKey("clear", key, pluginId), {
					once: true,
					pluginId,
					show,
				});
			}
		};

		/** A slot where the last Plugin to set a value wins. */
		const setLatest = (
			key: string,
			value: unknown,
			apply: (ui: PluginUI) => void,
			staysOnHost = false
		): void => {
			if (session.closed) {
				return;
			}
			const show = (ui: PluginUI): undefined => {
				apply(ui);
			};
			if (value === undefined) {
				forget(key, show, staysOnHost);
			} else {
				hold(key, show);
			}
			const hostUI = getHostUI(session);
			if (hostUI !== undefined) {
				show(hostUI);
			}
		};

		/** Decides an exclusive slot while no host is bound to decide it. */
		const claimWithoutHost = (
			surface: ExclusiveSurface
		): PluginUIContributionResult => {
			const ownerPluginId = contributions.get(slotKey(surface))?.pluginId;
			return ownerPluginId === undefined || ownerPluginId === pluginId
				? CONTRIBUTION_SUCCESS
				: Object.freeze({
						code: "plugin_ui_contribution_conflict",
						ownerPluginId,
						success: false,
						surface,
					});
		};

		/** A slot the first Plugin keeps. A bound host decides, because Sessions share its chrome. */
		const setExclusive = (
			surface: ExclusiveSurface,
			component: unknown,
			show: Contribution["show"]
		): PluginUIContributionResult | undefined => {
			if (session.closed) {
				return show(unsupportedPluginUI);
			}
			const hostUI = getHostUI(session);
			const result =
				hostUI === undefined ? claimWithoutHost(surface) : show(hostUI);
			if (component === undefined) {
				forget(slotKey(surface), show, surface !== "editor");
			} else if (result?.success !== false) {
				hold(slotKey(surface), show);
			}
			return result;
		};

		/** Adds one of many; the Plugin removes it with the returned function. */
		const register = (add: (ui: PluginUI) => () => void): (() => void) => {
			if (session.closed) {
				return noop;
			}
			const hostUI = getHostUI(session);
			let remove = hostUI === undefined ? noop : add(hostUI);
			const key = Symbol("plugin-ui-registration");
			hold(key, (ui): undefined => {
				remove = add(ui);
			});
			return () => {
				contributions.delete(key);
				remove();
			};
		};

		const shared = {
			select: (prompt, choices, options) =>
				host().select(prompt, choices, options),
			confirm: (title, message, options) =>
				host().confirm(title, message, options),
			input: (title, placeholder, options) =>
				host().input(title, placeholder, options),
			editor: (title, initialValue, options) =>
				host().editor(title, initialValue, options),
			notify: (message, level) => host().notify(message, level),
			setStatus: (key, value) =>
				setLatest(slotKey("status", pluginId, key), value, (ui) =>
					ui.setStatus(key, value)
				),
			setWidget: (key, content, options) => {
				const held =
					content === undefined || typeof content === "function"
						? content
						: Object.freeze([...content]);
				setLatest(slotKey("widget", pluginId, key), held, (ui) =>
					ui.setWidget(key, held, options)
				);
			},
			setTitle: (title) =>
				setLatest(slotKey("title"), title, (ui) => ui.setTitle(title), true),
		} satisfies Partial<PluginUI>;
		if (!supportsInteractiveUI(session.executionMode)) {
			return Object.freeze({ ...unsupportedPluginUI, ...shared });
		}
		return Object.freeze({
			...shared,
			custom: (factory, options) => host().custom(factory, options),
			setHeader: (component) =>
				setExclusive("header", component, (ui) => ui.setHeader(component)) ??
				CONTRIBUTION_SUCCESS,
			setFooter: (component) =>
				setExclusive("footer", component, (ui) => ui.setFooter(component)) ??
				CONTRIBUTION_SUCCESS,
			setEditorComponent: (component) =>
				setExclusive("editor", component, (ui) =>
					ui.setEditorComponent(component)
				),
			getEditorComponent: () => host().getEditorComponent(),
			setWorkingMessage: (message) =>
				setLatest(slotKey("workingMessage"), message, (ui) =>
					ui.setWorkingMessage(message)
				),
			setWorkingVisible: (visible) =>
				setLatest(slotKey("workingVisible"), visible, (ui) =>
					ui.setWorkingVisible(visible)
				),
			setWorkingIndicator: (indicator) => {
				const held =
					indicator === undefined
						? undefined
						: Object.freeze({
								...indicator,
								frames: Object.freeze([...indicator.frames]),
							});
				setLatest(slotKey("workingIndicator"), held, (ui) =>
					ui.setWorkingIndicator(held)
				);
			},
			setHiddenThinkingLabel: (label) =>
				setLatest(slotKey("hiddenThinkingLabel"), label, (ui) =>
					ui.setHiddenThinkingLabel(label)
				),
			// Not held: the user toggles this too, and reopening must keep their choice.
			getToolsExpanded: () => host().getToolsExpanded(),
			setToolsExpanded: (expanded) => host().setToolsExpanded(expanded),
			onTerminalInput: (handler) =>
				register((ui) => ui.onTerminalInput(handler)),
			addAutocompleteProvider: (provider, options) => {
				// Reject bad options here: without a host, nothing else would report them.
				normalizeAutocompleteTriggerCharacters(options);
				return register((ui) => ui.addAutocompleteProvider(provider, options));
			},
			getEditorText: () => host().getEditorText(),
			setEditorText: (text) => host().setEditorText(text),
			pasteToEditor: (text) => host().pasteToEditor(text),
			getAllThemes: () => host().getAllThemes(),
			getTheme: (name) => host().getTheme(name),
			setTheme: (theme) => host().setTheme(theme),
		} satisfies PluginUI);
	};

	const openPluginSession = (
		pluginId: string,
		sessionId: string
	): PluginSession | undefined => {
		const active = getSession(pluginId, sessionId);
		if (active === undefined) {
			return;
		}
		let sessionUI = sessions.get(sessionId);
		if (sessionUI === undefined) {
			sessionUI = { contributions: new Map(), plugins: new Map() };
			sessions.set(sessionId, sessionUI);
		}
		const current = sessionUI.plugins.get(pluginId);
		if (current !== undefined) {
			return current;
		}
		const session: PluginSession = {
			closed: false,
			executionMode: active.executionMode,
			handles: new Map(),
			pluginId,
			prompts: null,
			removeShortcuts: noop,
			sessionId,
			shortcuts: [],
			uis: { command: unsupportedPluginUI, event: unsupportedPluginUI },
		};
		const event = createUI(session, sessionUI.contributions);
		session.uis = {
			// A command the user just ran may open custom UI without an invitation.
			command: Object.freeze({
				...event,
				custom: (factory, options) =>
					(getHostUI(session, "command") ?? unsupportedPluginUI).custom(
						factory,
						options
					),
			} satisfies PluginUI),
			event,
		};
		sessionUI.plugins.set(pluginId, session);
		return session;
	};

	const closeSession = (sessionId: string): void => {
		const sessionUI = sessions.get(sessionId);
		if (sessionUI === undefined) {
			return;
		}
		sessions.delete(sessionId);
		for (const session of sessionUI.plugins.values()) {
			end(session);
		}
	};

	const releaseFromSession = (
		pluginId: string,
		{ contributions, plugins }: SessionUI
	): void => {
		const session = plugins.get(pluginId);
		if (session === undefined) {
			return;
		}
		end(session);
		plugins.delete(pluginId);
		for (const [key, contribution] of contributions) {
			if (contribution.pluginId === pluginId) {
				contributions.delete(key);
			}
		}
	};

	const detachSession = (sessionId: string): void => {
		for (const session of sessions.get(sessionId)?.plugins.values() ?? []) {
			detach(session);
		}
	};

	return Object.freeze({
		activateShortcuts(pluginId, sessionId, shortcuts) {
			const session =
				shortcuts.length === 0
					? undefined
					: openPluginSession(pluginId, sessionId);
			if (session === undefined) {
				return;
			}
			ignoreFailure(session.removeShortcuts);
			session.removeShortcuts = noop;
			session.shortcuts = shortcuts;
			registerShortcuts(session);
		},
		bind(sessionId, host) {
			if (!getKnownHosts().includes(host)) {
				knownHosts.add(new WeakRef(host));
			}
			detachSession(sessionId);
			const bound = Object.freeze({ host });
			boundHosts.set(sessionId, bound);
			const sessionUI = sessions.get(sessionId);
			if (sessionUI !== undefined) {
				showContributions(sessionId, sessionUI);
				for (const session of sessionUI.plugins.values()) {
					registerShortcuts(session);
				}
			}
			return () => {
				if (boundHosts.get(sessionId) !== bound) {
					return;
				}
				detachSession(sessionId);
				boundHosts.delete(sessionId);
			};
		},
		close(pluginIds) {
			for (const sessionId of [...sessions.keys()]) {
				closeSession(sessionId);
			}
			for (const host of getKnownHosts()) {
				for (const pluginId of pluginIds) {
					host.clearPlugin?.(pluginId);
				}
			}
		},
		closeSession,
		release(pluginId, sessionId) {
			if (sessionId !== undefined) {
				const sessionUI = sessions.get(sessionId);
				if (sessionUI !== undefined) {
					releaseFromSession(pluginId, sessionUI);
				}
				return;
			}
			for (const sessionUI of sessions.values()) {
				releaseFromSession(pluginId, sessionUI);
			}
			for (const host of getKnownHosts()) {
				host.clearPlugin?.(pluginId);
			}
		},
		ui: (pluginId, sessionId, invocation = "event") =>
			openPluginSession(pluginId, sessionId)?.uis[invocation] ??
			unsupportedPluginUI,
	});
};
