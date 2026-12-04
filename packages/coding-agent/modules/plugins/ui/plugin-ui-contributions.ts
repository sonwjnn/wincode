import { omitUndefined } from "@wincode/utils";
import { compareText } from "@/shared/utils/compare-text";
import type {
	PluginAutocompleteProviderFactory,
	PluginEditorComponent,
	PluginUI,
	PluginUIContributionResult,
	PluginUIFooterComponent,
	PluginUIHeaderComponent,
	PluginUIStatusContribution,
	PluginUIUpdate,
	PluginUIWidgetComponent,
	PluginUIWidgetContribution,
	PluginUIWidgetOptions,
	PluginUIWidgetPlacement,
	PluginUIWorkingIndicator,
} from "../public";

export type PluginUIViewContributions = Readonly<{
	hiddenThinkingLabel?: string;
	statuses: readonly PluginUIStatusContribution[];
	toolsExpanded?: boolean;
	widgets: readonly PluginUIWidgetContribution[];
	workingIndicator?: PluginUIWorkingIndicator;
	workingMessage?: string;
	workingVisible?: boolean;
}>;

export type PluginUIAutocompleteRegistration = Readonly<{
	owner: Readonly<{ pluginId: string; sessionId: string }>;
	provider: PluginAutocompleteProviderFactory;
}>;

export type PluginUITitleSnapshot = Readonly<{
	pluginId: string;
	value: string;
}> | null;

type PluginUIOwnedValue<Value> = Readonly<{
	pluginId: string;
	value: Value;
}>;

export type PluginUIChromeSnapshot = Readonly<{
	header: Readonly<{
		component: PluginUIHeaderComponent;
		pluginId: string;
		revision: number;
	}> | null;
	footer: Readonly<{
		component: PluginUIFooterComponent;
		pluginId: string;
		revision: number;
	}> | null;
}>;

export const EMPTY_PLUGIN_UI_VIEW: PluginUIViewContributions = Object.freeze({
	statuses: Object.freeze([]),
	widgets: Object.freeze([]),
});

export const EMPTY_PLUGIN_UI_CHROME: PluginUIChromeSnapshot = Object.freeze({
	header: null,
	footer: null,
});

const CONTRIBUTION_SUCCESS: PluginUIContributionResult = Object.freeze({
	success: true,
});

const contributionConflict = (
	surface: "header" | "footer"
): PluginUIContributionResult =>
	Object.freeze({
		code: "plugin_ui_contribution_conflict",
		success: false,
		surface,
	});

export type PluginUIContributionBindingOptions = Readonly<{
	admitUpdate?: (update: PluginUIUpdate) => boolean;
	allowWidgetComponents?: boolean;
}>;

type PluginUIUpdateControls = Pick<
	PluginUI,
	"setStatus" | "setWidget" | "setTitle"
> &
	Readonly<{
		getWidgetUpdate: (
			key: string,
			content: readonly string[] | PluginUIWidgetComponent | undefined,
			options?: PluginUIWidgetOptions
		) => Extract<PluginUIUpdate, { type: "widget" }> | undefined;
	}>;

export type PluginUIContributionOwner = Readonly<{
	addAutocomplete: (
		provider: PluginAutocompleteProviderFactory
	) => PluginUIAutocompleteRegistration;
	clearView: () => readonly PluginUIUpdate[];
	getEditorComponent: () => PluginEditorComponent | undefined;
	getToolsExpanded: () => boolean;
	removeAutocomplete: (registration: PluginUIAutocompleteRegistration) => void;
	setEditor: (
		component: PluginEditorComponent | undefined
	) => PluginUIContributionResult;
	setFooter: (
		component: PluginUIFooterComponent | undefined
	) => PluginUIContributionResult;
	setHeader: (
		component: PluginUIHeaderComponent | undefined
	) => PluginUIContributionResult;
	setHiddenThinkingLabel: (label: string | undefined) => void;
	setStatus: (key: string, value: string | undefined) => void;
	setTitle: (title: string | undefined) => void;
	setToolsExpanded: (expanded: boolean) => void;
	setWidget: (
		key: string,
		content: readonly string[] | PluginUIWidgetComponent | undefined,
		options?: PluginUIWidgetOptions
	) => void;
	setWorkingIndicator: (
		indicator: PluginUIWorkingIndicator | undefined
	) => void;
	setWorkingMessage: (message: string | undefined) => void;
	setWorkingVisible: (visible: boolean) => void;
}>;

export type PluginUIContributionStore = Readonly<{
	bindOwner: (
		owner: Readonly<{ pluginId: string; sessionId?: string }>,
		publish: PluginUIUpdateSink,
		options?: PluginUIContributionBindingOptions
	) => PluginUIContributionOwner;
	clearPlugin: (pluginId: string) => readonly PluginUIUpdate[];
	createUpdateControls: (
		pluginId: string,
		publish: PluginUIUpdateSink,
		sessionId?: string
	) => PluginUIUpdateControls;
	applyUpdate: (update: PluginUIUpdate) => boolean;
	clearView: (sessionId: string, pluginId: string) => readonly PluginUIUpdate[];
	close: () => void;
	getActiveEditor: (sessionId: string) => PluginEditorComponent | undefined;
	getEditorPluginId: (sessionId: string) => string | undefined;
	getAutocompleteProviders: (
		sessionId: string
	) => readonly PluginAutocompleteProviderFactory[];
	getChromeSnapshot: () => PluginUIChromeSnapshot;
	getSnapshot: (sessionId: string) => PluginUIViewContributions;
	getTitle: () => PluginUITitleSnapshot;
	setEditor: (
		sessionId: string,
		pluginId: string,
		component: PluginEditorComponent | undefined
	) => PluginUIContributionResult;
	addAutocomplete: (registration: PluginUIAutocompleteRegistration) => void;
	removeAutocomplete: (registration: PluginUIAutocompleteRegistration) => void;
	subscribeEditor: (sessionId: string, listener: () => void) => () => void;
	subscribeAutocomplete: (
		sessionId: string,
		listener: () => void
	) => () => void;
	setFooter: (
		pluginId: string,
		component: PluginUIFooterComponent | undefined
	) => PluginUIContributionResult;
	setHeader: (
		pluginId: string,
		component: PluginUIHeaderComponent | undefined
	) => PluginUIContributionResult;
	setHiddenThinkingLabel: (
		sessionId: string,
		pluginId: string,
		label: string | undefined
	) => void;
	setTitle: (pluginId: string, title: string | undefined) => boolean;
	setToolsExpanded: (
		sessionId: string,
		pluginId: string,
		expanded: boolean
	) => void;
	setWorkingIndicator: (
		sessionId: string,
		pluginId: string,
		indicator: PluginUIWorkingIndicator | undefined
	) => void;
	setWorkingMessage: (
		sessionId: string,
		pluginId: string,
		message: string | undefined
	) => void;
	setWorkingVisible: (
		sessionId: string,
		pluginId: string,
		visible: boolean
	) => void;
	subscribeChrome: (listener: () => void) => () => void;
	subscribeTitle: (listener: () => void) => () => void;
	setStatus: (
		sessionId: string,
		pluginId: string,
		key: string,
		value: string | undefined
	) => void;
	setWidget: (
		sessionId: string,
		pluginId: string,
		key: string,
		content: readonly string[] | PluginUIWidgetComponent | undefined,
		placement: PluginUIWidgetPlacement
	) => void;
	subscribe: (sessionId: string, listener: () => void) => () => void;
}>;

type MutablePluginUIWidget =
	| Readonly<{
			component: PluginUIWidgetComponent;
			placement: PluginUIWidgetPlacement;
	  }>
	| Readonly<{
			lines: readonly string[];
			placement: PluginUIWidgetPlacement;
	  }>;

type MutablePluginUIView = {
	hiddenThinkingLabel: PluginUIOwnedValue<string> | undefined;
	statuses: Map<string, Map<string, string>>;
	toolsExpanded: PluginUIOwnedValue<boolean> | undefined;
	widgets: Map<string, Map<string, MutablePluginUIWidget>>;
	workingIndicator: PluginUIOwnedValue<PluginUIWorkingIndicator> | undefined;
	workingMessage: PluginUIOwnedValue<string> | undefined;
	workingVisible: PluginUIOwnedValue<boolean> | undefined;
};

const isWidgetComponent = (
	content: readonly string[] | PluginUIWidgetComponent
): content is PluginUIWidgetComponent => typeof content === "function";

const sameLines = (
	left: readonly string[],
	right: readonly string[]
): boolean =>
	left.length === right.length &&
	left.every((line, index) => line === right[index]);

const setWidgetValue = (
	ownerWidgets: Map<string, MutablePluginUIWidget>,
	key: string,
	content: readonly string[] | PluginUIWidgetComponent,
	placement: PluginUIWidgetPlacement
): boolean => {
	const current = ownerWidgets.get(key);
	if (isWidgetComponent(content)) {
		if (
			current !== undefined &&
			"component" in current &&
			current.component === content &&
			current.placement === placement
		) {
			return false;
		}
		ownerWidgets.set(key, Object.freeze({ component: content, placement }));
		return true;
	}
	const copiedLines = Object.freeze([...content]);
	if (
		current !== undefined &&
		"lines" in current &&
		current.placement === placement &&
		sameLines(current.lines, copiedLines)
	) {
		return false;
	}
	ownerWidgets.set(key, Object.freeze({ lines: copiedLines, placement }));
	return true;
};

const createSnapshot = (
	view: MutablePluginUIView | undefined
): PluginUIViewContributions => {
	if (view === undefined) {
		return EMPTY_PLUGIN_UI_VIEW;
	}
	const statuses = [...view.statuses.entries()]
		.flatMap(([pluginId, values]) =>
			[...values.entries()].map(([key, value]) =>
				Object.freeze({ key, pluginId, value })
			)
		)
		.sort(
			(left, right) =>
				compareText(left.pluginId, right.pluginId) ||
				compareText(left.key, right.key)
		);
	const widgets = [...view.widgets.entries()]
		.flatMap(([pluginId, values]) =>
			[...values.entries()].map(([key, value]) =>
				Object.freeze({
					key,
					placement: value.placement,
					pluginId,
					...("lines" in value
						? { lines: value.lines }
						: { component: value.component }),
				})
			)
		)
		.sort(
			(left, right) =>
				compareText(left.pluginId, right.pluginId) ||
				compareText(left.key, right.key)
		);
	if (
		statuses.length === 0 &&
		widgets.length === 0 &&
		view.hiddenThinkingLabel === undefined &&
		view.toolsExpanded === undefined &&
		view.workingIndicator === undefined &&
		view.workingMessage === undefined &&
		view.workingVisible === undefined
	) {
		return EMPTY_PLUGIN_UI_VIEW;
	}
	return Object.freeze({
		statuses: Object.freeze(statuses),
		widgets: Object.freeze(widgets),
		...omitUndefined({
			hiddenThinkingLabel: view.hiddenThinkingLabel?.value,
			toolsExpanded: view.toolsExpanded?.value,
			workingIndicator: view.workingIndicator?.value,
			workingMessage: view.workingMessage?.value,
			workingVisible: view.workingVisible?.value,
		}),
	});
};

const resetUpdatesForPluginView = (
	pluginId: string,
	view: MutablePluginUIView
): PluginUIUpdate[] => {
	const updates: PluginUIUpdate[] = [];
	for (const key of view.statuses.get(pluginId)?.keys() ?? []) {
		updates.push(Object.freeze({ type: "status", pluginId, key, value: null }));
	}
	for (const [key, widget] of view.widgets.get(pluginId) ?? []) {
		if (!("lines" in widget)) {
			continue;
		}
		updates.push(
			Object.freeze({
				type: "widget",
				pluginId,
				key,
				value: null,
				placement: widget.placement,
			})
		);
	}
	return updates;
};

export const createPluginUIContributionStore =
	(): PluginUIContributionStore => {
		const views = new Map<string, MutablePluginUIView>();
		const snapshots = new Map<string, PluginUIViewContributions>();
		const listeners = new Map<string, Set<() => void>>();
		const chromeListeners = new Set<() => void>();
		const titleListeners = new Set<() => void>();
		const textWidgetKeysByOwner = new Map<
			string,
			Map<string | undefined, Set<string>>
		>();
		const editors = new Map<
			string,
			Readonly<{ component: PluginEditorComponent; pluginId: string }>
		>();
		const editorListeners = new Map<string, Set<() => void>>();
		const autocomplete = new Map<string, PluginUIAutocompleteRegistration[]>();
		const autocompleteSnapshots = new Map<
			string,
			readonly PluginAutocompleteProviderFactory[]
		>();
		const autocompleteListeners = new Map<string, Set<() => void>>();
		let titleSnapshot: PluginUITitleSnapshot = null;
		let header: PluginUIChromeSnapshot["header"] = null;
		let footer: PluginUIChromeSnapshot["footer"] = null;
		let chromeRevision = 0;
		let chromeSnapshot = EMPTY_PLUGIN_UI_CHROME;
		const publishChrome = (): void => {
			chromeSnapshot =
				header === null && footer === null
					? EMPTY_PLUGIN_UI_CHROME
					: Object.freeze({ header, footer });
			for (const listener of [...chromeListeners]) {
				listener();
			}
		};
		const notifySessionListeners = (
			listeners: Map<string, Set<() => void>>,
			sessionId: string
		): void => {
			for (const listener of [...(listeners.get(sessionId) ?? [])]) {
				listener();
			}
		};
		const publishTitle = (): void => {
			for (const listener of [...titleListeners]) {
				listener();
			}
		};
		const publish = (sessionId: string): void => {
			const snapshot = createSnapshot(views.get(sessionId));
			if (snapshot === EMPTY_PLUGIN_UI_VIEW) {
				snapshots.delete(sessionId);
			} else {
				snapshots.set(sessionId, snapshot);
			}
			for (const listener of [...(listeners.get(sessionId) ?? [])]) {
				listener();
			}
		};
		const viewFor = (sessionId: string): MutablePluginUIView => {
			let view = views.get(sessionId);
			if (view === undefined) {
				view = {
					hiddenThinkingLabel: undefined,
					statuses: new Map(),
					toolsExpanded: undefined,
					widgets: new Map(),
					workingIndicator: undefined,
					workingMessage: undefined,
					workingVisible: undefined,
				};
				views.set(sessionId, view);
			}
			return view;
		};
		const removeEmptyOwner = <Value>(
			values: Map<string, Map<string, Value>>,
			pluginId: string
		): void => {
			const ownerValues = values.get(pluginId);
			if (ownerValues?.size === 0) {
				values.delete(pluginId);
			}
		};
		const removeEmptyView = (
			sessionId: string,
			view: MutablePluginUIView
		): void => {
			if (
				view.statuses.size === 0 &&
				view.widgets.size === 0 &&
				view.hiddenThinkingLabel === undefined &&
				view.toolsExpanded === undefined &&
				view.workingIndicator === undefined &&
				view.workingMessage === undefined &&
				view.workingVisible === undefined
			) {
				views.delete(sessionId);
			}
		};
		const clearOwnedControls = (
			view: MutablePluginUIView,
			pluginId: string
		): boolean => {
			let changed = false;
			if (view.hiddenThinkingLabel?.pluginId === pluginId) {
				view.hiddenThinkingLabel = undefined;
				changed = true;
			}
			if (view.toolsExpanded?.pluginId === pluginId) {
				view.toolsExpanded = undefined;
				changed = true;
			}
			if (view.workingIndicator?.pluginId === pluginId) {
				view.workingIndicator = undefined;
				changed = true;
			}
			if (view.workingMessage?.pluginId === pluginId) {
				view.workingMessage = undefined;
				changed = true;
			}
			if (view.workingVisible?.pluginId === pluginId) {
				view.workingVisible = undefined;
				changed = true;
			}
			return changed;
		};
		const setOwnedControl = <Value>(
			sessionId: string,
			pluginId: string,
			value: Value | undefined,
			getCurrent: (
				view: MutablePluginUIView
			) => PluginUIOwnedValue<Value> | undefined,
			setCurrent: (
				view: MutablePluginUIView,
				current: PluginUIOwnedValue<Value> | undefined
			) => void
		): void => {
			const view = viewFor(sessionId);
			const current = getCurrent(view);
			if (value === undefined && current?.pluginId !== pluginId) {
				return;
			}
			if (
				value !== undefined &&
				current?.pluginId === pluginId &&
				Object.is(current.value, value)
			) {
				return;
			}
			setCurrent(
				view,
				value === undefined ? undefined : Object.freeze({ pluginId, value })
			);
			removeEmptyView(sessionId, view);
			publish(sessionId);
		};
		const setHeader = (
			pluginId: string,
			component: PluginUIHeaderComponent | undefined
		): PluginUIContributionResult => {
			if (component === undefined) {
				if (header === null) {
					return CONTRIBUTION_SUCCESS;
				}
				if (header.pluginId !== pluginId) {
					return contributionConflict("header");
				}
				header = null;
				publishChrome();
				return CONTRIBUTION_SUCCESS;
			}
			if (header !== null && header.pluginId !== pluginId) {
				return contributionConflict("header");
			}
			if (header?.component === component) {
				return CONTRIBUTION_SUCCESS;
			}
			header = Object.freeze({
				component,
				pluginId,
				revision: ++chromeRevision,
			});
			publishChrome();
			return CONTRIBUTION_SUCCESS;
		};
		const setTitle = (pluginId: string, value: string | undefined): boolean => {
			if (value === undefined) {
				if (titleSnapshot?.pluginId !== pluginId) {
					return false;
				}
				titleSnapshot = null;
				publishTitle();
				return true;
			}
			if (
				titleSnapshot?.pluginId === pluginId &&
				titleSnapshot.value === value
			) {
				return true;
			}
			titleSnapshot = Object.freeze({ pluginId, value });
			publishTitle();
			return true;
		};
		const applyStatusUpdate = (
			update: Extract<PluginUIUpdate, { type: "status" }>
		): void => {
			const view = viewFor("rpc");
			let values = view.statuses.get(update.pluginId);
			if (update.value === null) {
				if (values?.delete(update.key) !== true) {
					return;
				}
				removeEmptyOwner(view.statuses, update.pluginId);
			} else {
				if (values === undefined) {
					values = new Map();
					view.statuses.set(update.pluginId, values);
				}
				values.set(update.key, update.value);
			}
			removeEmptyView("rpc", view);
			publish("rpc");
		};
		const applyWidgetUpdate = (
			update: Extract<PluginUIUpdate, { type: "widget" }>
		): void => {
			const view = viewFor("rpc");
			let values = view.widgets.get(update.pluginId);
			if (update.value === null) {
				if (values?.delete(update.key) !== true) {
					return;
				}
				removeEmptyOwner(view.widgets, update.pluginId);
			} else {
				if (values === undefined) {
					values = new Map();
					view.widgets.set(update.pluginId, values);
				}
				setWidgetValue(values, update.key, update.value, update.placement);
			}
			removeEmptyView("rpc", view);
			publish("rpc");
		};
		const setFooter = (
			pluginId: string,
			component: PluginUIFooterComponent | undefined
		): PluginUIContributionResult => {
			if (component === undefined) {
				if (footer === null) {
					return CONTRIBUTION_SUCCESS;
				}
				if (footer.pluginId !== pluginId) {
					return contributionConflict("footer");
				}
				footer = null;
				publishChrome();
				return CONTRIBUTION_SUCCESS;
			}
			if (footer !== null && footer.pluginId !== pluginId) {
				return contributionConflict("footer");
			}
			if (footer?.component === component) {
				return CONTRIBUTION_SUCCESS;
			}
			footer = Object.freeze({
				component,
				pluginId,
				revision: ++chromeRevision,
			});
			publishChrome();
			return CONTRIBUTION_SUCCESS;
		};

		let store: PluginUIContributionStore;
		store = Object.freeze({
			bindOwner(owner, publish, options) {
				return bindPluginUIContributionOwner(store, owner, publish, options);
			},
			createUpdateControls(pluginId, publish, sessionId) {
				let sessions = textWidgetKeysByOwner.get(pluginId);
				if (sessions === undefined) {
					sessions = new Map();
					textWidgetKeysByOwner.set(pluginId, sessions);
				}
				let keys = sessions.get(sessionId);
				if (keys === undefined) {
					keys = new Set();
					sessions.set(sessionId, keys);
				}
				return createPluginUIUpdateControls(pluginId, publish, keys);
			},
			applyUpdate(update) {
				if (update.type === "title") {
					return setTitle(update.pluginId, update.value ?? undefined);
				}
				if (update.type === "status") {
					applyStatusUpdate(update);
				} else {
					applyWidgetUpdate(update);
				}
				return true;
			},
			// Keep the plugin-wide reset sequence centralized so protocol reset order stays stable.
			// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the reset coordinates all owner-scoped contribution surfaces.
			clearPlugin(pluginId) {
				textWidgetKeysByOwner.delete(pluginId);
				const updates: PluginUIUpdate[] = [];
				for (const [sessionId, view] of views) {
					updates.push(...resetUpdatesForPluginView(pluginId, view));
					const statusesChanged = view.statuses.delete(pluginId);
					const widgetsChanged = view.widgets.delete(pluginId);
					const controlsChanged = clearOwnedControls(view, pluginId);
					if (statusesChanged || widgetsChanged || controlsChanged) {
						removeEmptyView(sessionId, view);
						publish(sessionId);
					}
				}
				for (const [sessionId, editor] of editors) {
					if (editor.pluginId === pluginId) {
						editors.delete(sessionId);
						notifySessionListeners(editorListeners, sessionId);
					}
				}
				for (const [sessionId, registrations] of autocomplete) {
					const remaining = registrations.filter(
						(entry) => entry.owner.pluginId !== pluginId
					);
					if (remaining.length !== registrations.length) {
						if (remaining.length === 0) {
							autocomplete.delete(sessionId);
						} else {
							autocomplete.set(sessionId, remaining);
						}
						autocompleteSnapshots.delete(sessionId);
						notifySessionListeners(autocompleteListeners, sessionId);
					}
				}
				let chromeChanged = false;
				if (header?.pluginId === pluginId) {
					header = null;
					chromeChanged = true;
				}
				if (footer?.pluginId === pluginId) {
					footer = null;
					chromeChanged = true;
				}
				if (chromeChanged) {
					publishChrome();
				}
				if (titleSnapshot?.pluginId === pluginId) {
					titleSnapshot = null;
					updates.push(Object.freeze({ type: "title", pluginId, value: null }));
					publishTitle();
				}
				return Object.freeze(updates);
			},
			clearView(sessionId, pluginId) {
				const ownerSessions = textWidgetKeysByOwner.get(pluginId);
				ownerSessions?.delete(sessionId);
				if (ownerSessions?.size === 0) {
					textWidgetKeysByOwner.delete(pluginId);
				}
				const view = views.get(sessionId);
				if (view === undefined) {
					if (editors.get(sessionId)?.pluginId === pluginId) {
						editors.delete(sessionId);
						notifySessionListeners(editorListeners, sessionId);
					}
					return Object.freeze([]);
				}
				const updates = resetUpdatesForPluginView(pluginId, view);
				const statusesChanged = view.statuses.delete(pluginId);
				const widgetsChanged = view.widgets.delete(pluginId);
				const controlsChanged = clearOwnedControls(view, pluginId);
				const editor = editors.get(sessionId);
				const editorChanged = editor?.pluginId === pluginId;
				if (editorChanged) {
					editors.delete(sessionId);
				}
				if (
					!(
						statusesChanged ||
						widgetsChanged ||
						controlsChanged ||
						editorChanged
					)
				) {
					return Object.freeze(updates);
				}
				removeEmptyView(sessionId, view);
				publish(sessionId);
				if (editorChanged) {
					notifySessionListeners(editorListeners, sessionId);
				}
				return Object.freeze(updates);
			},
			close() {
				textWidgetKeysByOwner.clear();
				editors.clear();
				autocomplete.clear();
				autocompleteSnapshots.clear();
				for (const sessionId of editorListeners.keys()) {
					notifySessionListeners(editorListeners, sessionId);
				}
				for (const sessionId of autocompleteListeners.keys()) {
					notifySessionListeners(autocompleteListeners, sessionId);
				}
				const sessionIds = new Set([...views.keys(), ...snapshots.keys()]);
				views.clear();
				snapshots.clear();
				for (const sessionId of sessionIds) {
					publish(sessionId);
				}
				if (titleSnapshot !== null) {
					titleSnapshot = null;
					publishTitle();
				}
				if (header !== null || footer !== null) {
					header = null;
					footer = null;
					publishChrome();
				}
			},
			getActiveEditor: (sessionId) => editors.get(sessionId)?.component,
			getEditorPluginId: (sessionId) => editors.get(sessionId)?.pluginId,
			getAutocompleteProviders(sessionId) {
				let snapshot = autocompleteSnapshots.get(sessionId);
				if (snapshot === undefined) {
					snapshot = Object.freeze(
						(autocomplete.get(sessionId) ?? []).map(({ provider }) => provider)
					);
					autocompleteSnapshots.set(sessionId, snapshot);
				}
				return snapshot;
			},
			getChromeSnapshot: () => chromeSnapshot,
			getSnapshot: (sessionId) =>
				snapshots.get(sessionId) ?? EMPTY_PLUGIN_UI_VIEW,
			getTitle: () => titleSnapshot,
			setFooter,
			setHeader,
			setEditor(sessionId, pluginId, component) {
				const current = editors.get(sessionId);
				if (current !== undefined && current.pluginId !== pluginId) {
					return Object.freeze({
						code: "plugin_ui_contribution_conflict",
						ownerPluginId: current.pluginId,
						success: false,
						surface: "editor",
					});
				}
				if (component === undefined) {
					if (current === undefined) {
						return CONTRIBUTION_SUCCESS;
					}
					editors.delete(sessionId);
				} else {
					if (current?.component === component) {
						return CONTRIBUTION_SUCCESS;
					}
					editors.set(sessionId, Object.freeze({ component, pluginId }));
				}
				notifySessionListeners(editorListeners, sessionId);
				return CONTRIBUTION_SUCCESS;
			},
			addAutocomplete(registration) {
				const sessionId = registration.owner.sessionId;
				autocomplete.set(sessionId, [
					...(autocomplete.get(sessionId) ?? []),
					registration,
				]);
				autocompleteSnapshots.delete(sessionId);
				notifySessionListeners(autocompleteListeners, sessionId);
			},
			removeAutocomplete(registration) {
				const sessionId = registration.owner.sessionId;
				const current = autocomplete.get(sessionId);
				if (current === undefined || !current.includes(registration)) {
					return;
				}
				const next = current.filter((entry) => entry !== registration);
				if (next.length === 0) {
					autocomplete.delete(sessionId);
				} else {
					autocomplete.set(sessionId, next);
				}
				autocompleteSnapshots.delete(sessionId);
				notifySessionListeners(autocompleteListeners, sessionId);
			},
			subscribeEditor(sessionId, listener) {
				let current = editorListeners.get(sessionId);
				if (current === undefined) {
					current = new Set();
					editorListeners.set(sessionId, current);
				}
				current.add(listener);
				return () => {
					current?.delete(listener);
					if (current?.size === 0) {
						editorListeners.delete(sessionId);
					}
				};
			},
			subscribeAutocomplete(sessionId, listener) {
				let current = autocompleteListeners.get(sessionId);
				if (current === undefined) {
					current = new Set();
					autocompleteListeners.set(sessionId, current);
				}
				current.add(listener);
				return () => {
					current?.delete(listener);
					if (current?.size === 0) {
						autocompleteListeners.delete(sessionId);
					}
				};
			},
			setHiddenThinkingLabel(sessionId, pluginId, label) {
				setOwnedControl(
					sessionId,
					pluginId,
					label,
					(view) => view.hiddenThinkingLabel,
					(view, current) => {
						view.hiddenThinkingLabel = current;
					}
				);
			},
			setTitle,
			setToolsExpanded(sessionId, pluginId, expanded) {
				setOwnedControl(
					sessionId,
					pluginId,
					expanded,
					(view) => view.toolsExpanded,
					(view, current) => {
						view.toolsExpanded = current;
					}
				);
			},
			setWorkingIndicator(sessionId, pluginId, indicator) {
				const copiedIndicator =
					indicator === undefined
						? undefined
						: Object.freeze({
								...indicator,
								frames: Object.freeze([...indicator.frames]),
							});
				setOwnedControl(
					sessionId,
					pluginId,
					copiedIndicator,
					(view) => view.workingIndicator,
					(view, current) => {
						view.workingIndicator = current;
					}
				);
			},
			setWorkingMessage(sessionId, pluginId, message) {
				setOwnedControl(
					sessionId,
					pluginId,
					message,
					(view) => view.workingMessage,
					(view, current) => {
						view.workingMessage = current;
					}
				);
			},
			setWorkingVisible(sessionId, pluginId, visible) {
				setOwnedControl(
					sessionId,
					pluginId,
					visible,
					(view) => view.workingVisible,
					(view, current) => {
						view.workingVisible = current;
					}
				);
			},
			subscribeChrome(listener) {
				chromeListeners.add(listener);
				return () => chromeListeners.delete(listener);
			},
			setStatus(sessionId, pluginId, key, value) {
				const view = viewFor(sessionId);
				let ownerStatuses = view.statuses.get(pluginId);
				if (value === undefined) {
					if (ownerStatuses?.delete(key) !== true) {
						return;
					}
					removeEmptyOwner(view.statuses, pluginId);
				} else {
					if (ownerStatuses === undefined) {
						ownerStatuses = new Map();
						view.statuses.set(pluginId, ownerStatuses);
					}
					if (ownerStatuses.get(key) === value) {
						return;
					}
					ownerStatuses.set(key, value);
				}
				removeEmptyView(sessionId, view);
				publish(sessionId);
			},
			setWidget(sessionId, pluginId, key, content, placement) {
				const view = viewFor(sessionId);
				let ownerWidgets = view.widgets.get(pluginId);
				if (content === undefined) {
					if (ownerWidgets?.delete(key) !== true) {
						return;
					}
					removeEmptyOwner(view.widgets, pluginId);
				} else {
					if (ownerWidgets === undefined) {
						ownerWidgets = new Map();
						view.widgets.set(pluginId, ownerWidgets);
					}
					if (!setWidgetValue(ownerWidgets, key, content, placement)) {
						return;
					}
				}
				removeEmptyView(sessionId, view);
				publish(sessionId);
			},
			subscribeTitle(listener) {
				titleListeners.add(listener);
				return () => titleListeners.delete(listener);
			},
			subscribe(sessionId, listener) {
				let viewListeners = listeners.get(sessionId);
				if (viewListeners === undefined) {
					viewListeners = new Set();
					listeners.set(sessionId, viewListeners);
				}
				viewListeners.add(listener);
				return () => {
					viewListeners?.delete(listener);
					if (viewListeners?.size === 0) {
						listeners.delete(sessionId);
					}
				};
			},
		});
		return store;
	};

export type PluginUIUpdateSink = (update: PluginUIUpdate) => void;

const bindPluginUIContributionOwner = (
	store: PluginUIContributionStore,
	owner: Readonly<{ pluginId: string; sessionId?: string }>,
	publish: PluginUIUpdateSink,
	bindingOptions: PluginUIContributionBindingOptions = {}
): PluginUIContributionOwner => {
	const controls = store.createUpdateControls(
		owner.pluginId,
		publish,
		owner.sessionId
	);
	return Object.freeze({
		addAutocomplete(provider) {
			if (owner.sessionId === undefined) {
				throw new Error("Autocomplete registration requires a Session owner.");
			}
			const registration = Object.freeze({
				owner: { pluginId: owner.pluginId, sessionId: owner.sessionId },
				provider,
			});
			store.addAutocomplete(registration);
			return registration;
		},
		clearView: () =>
			owner.sessionId === undefined
				? Object.freeze([])
				: store.clearView(owner.sessionId, owner.pluginId),
		getEditorComponent: () =>
			owner.sessionId === undefined ||
			store.getEditorPluginId(owner.sessionId) !== owner.pluginId
				? undefined
				: store.getActiveEditor(owner.sessionId),
		getToolsExpanded: () =>
			owner.sessionId === undefined
				? false
				: (store.getSnapshot(owner.sessionId).toolsExpanded ?? false),
		removeAutocomplete: (registration) =>
			store.removeAutocomplete(registration),
		setEditor: (component) =>
			owner.sessionId === undefined
				? CONTRIBUTION_SUCCESS
				: store.setEditor(owner.sessionId, owner.pluginId, component),
		setFooter: (component) => store.setFooter(owner.pluginId, component),
		setHeader: (component) => store.setHeader(owner.pluginId, component),
		setHiddenThinkingLabel: (label) => {
			if (owner.sessionId !== undefined) {
				store.setHiddenThinkingLabel(owner.sessionId, owner.pluginId, label);
			}
		},
		setStatus: (key, value) => {
			if (owner.sessionId === undefined) {
				return;
			}
			const update: PluginUIUpdate = {
				type: "status",
				pluginId: owner.pluginId,
				key,
				value: value ?? null,
			};
			if (bindingOptions.admitUpdate?.(update) === false) {
				return;
			}
			store.setStatus(owner.sessionId, owner.pluginId, key, value);
			controls.setStatus(key, value);
		},
		setTitle: (title) => {
			const update: PluginUIUpdate = {
				type: "title",
				pluginId: owner.pluginId,
				value: title ?? null,
			};
			if (bindingOptions.admitUpdate?.(update) === false) {
				return;
			}
			if (store.setTitle(owner.pluginId, title)) {
				controls.setTitle(title);
			}
		},
		setToolsExpanded: (expanded) => {
			if (owner.sessionId !== undefined) {
				store.setToolsExpanded(owner.sessionId, owner.pluginId, expanded);
			}
		},
		setWidget: (key, content, options) => {
			if (owner.sessionId === undefined) {
				return;
			}
			const placement = options?.placement ?? "aboveEditor";
			const projectedUpdate = controls.getWidgetUpdate(key, content, options);
			if (
				projectedUpdate !== undefined &&
				bindingOptions.admitUpdate?.(projectedUpdate) === false
			) {
				return;
			}
			if (
				projectedUpdate === undefined &&
				bindingOptions.allowWidgetComponents === false
			) {
				return;
			}
			const storedContent =
				content !== undefined &&
				typeof content === "function" &&
				bindingOptions.allowWidgetComponents === false
					? undefined
					: content;
			store.setWidget(
				owner.sessionId,
				owner.pluginId,
				key,
				storedContent,
				placement
			);
			controls.setWidget(key, content, { placement });
		},
		setWorkingIndicator: (indicator) => {
			if (owner.sessionId !== undefined) {
				store.setWorkingIndicator(owner.sessionId, owner.pluginId, indicator);
			}
		},
		setWorkingMessage: (message) => {
			if (owner.sessionId !== undefined) {
				store.setWorkingMessage(owner.sessionId, owner.pluginId, message);
			}
		},
		setWorkingVisible: (visible) => {
			if (owner.sessionId !== undefined) {
				store.setWorkingVisible(owner.sessionId, owner.pluginId, visible);
			}
		},
	});
};

export const createPluginUIUpdateControls = (
	pluginId: string,
	publish: PluginUIUpdateSink,
	textWidgetKeys: Set<string> = new Set()
): PluginUIUpdateControls => {
	const getWidgetUpdate: PluginUIUpdateControls["getWidgetUpdate"] = (
		key,
		content,
		options
	) => {
		if (
			content !== undefined &&
			!Array.isArray(content) &&
			!textWidgetKeys.has(key)
		) {
			return;
		}
		return Object.freeze({
			type: "widget",
			pluginId,
			key,
			value: Array.isArray(content) ? Object.freeze([...content]) : null,
			placement: options?.placement ?? "aboveEditor",
		});
	};
	return Object.freeze({
		setStatus(key, value) {
			publish(
				Object.freeze({
					type: "status",
					pluginId,
					key,
					value: value ?? null,
				})
			);
		},
		getWidgetUpdate,
		setWidget(key, content, options?: PluginUIWidgetOptions) {
			const update = getWidgetUpdate(key, content, options);
			if (update === undefined) {
				return;
			}
			if (Array.isArray(content)) {
				textWidgetKeys.add(key);
			} else {
				textWidgetKeys.delete(key);
			}
			publish(update);
		},
		setTitle(value) {
			publish(Object.freeze({ type: "title", pluginId, value: value ?? null }));
		},
	});
};
