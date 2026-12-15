import { expect, test } from "bun:test";
import type {
	PluginEditorComponent,
	PluginUI,
	PluginUIHeaderComponent,
} from "@/modules/plugins/public";
import { createPluginSessionUI } from "@/modules/plugins/ui/plugin-session-ui";
import { unsupportedPluginUI } from "@/modules/plugins/ui/plugin-ui-default";
import type { PluginUIHostBinding } from "@/modules/plugins/ui/plugin-ui-host-contract";

/** One application host: views come and go, but its header and title stay. */
const createHost = () => {
	const chrome: {
		header?: Readonly<{ component: PluginUIHeaderComponent; pluginId: string }>;
		title?: string;
	} = {};
	const calls: string[] = [];
	const editors = new Map<string, PluginEditorComponent>();
	const inputs = new Set<string>();
	const shortcuts = new Map<string, () => void>();
	const statuses = new Map<string, string>();
	const host: PluginUIHostBinding = {
		clearPlugin: (pluginId) => calls.push(`clear:${pluginId}`),
		close: () => undefined,
		create: ({ pluginId }) => {
			const owned = new Set<string>();
			const ui: PluginUI = {
				...unsupportedPluginUI,
				onTerminalInput: () => {
					inputs.add(pluginId);
					return () => inputs.delete(pluginId);
				},
				setEditorComponent: (component) => {
					if (component === undefined) {
						editors.delete(pluginId);
					} else {
						editors.set(pluginId, component);
					}
					return { success: true };
				},
				setHeader: (component) => {
					if (
						chrome.header !== undefined &&
						chrome.header.pluginId !== pluginId
					) {
						return {
							code: "plugin_ui_contribution_conflict",
							success: false,
							surface: "header",
						};
					}
					chrome.header =
						component === undefined ? undefined : { component, pluginId };
					return { success: true };
				},
				setStatus: (key, value) => {
					if (value === undefined) {
						statuses.delete(`${pluginId}:${key}`);
					} else {
						statuses.set(`${pluginId}:${key}`, value);
						owned.add(`${pluginId}:${key}`);
					}
				},
				setTitle: (title) => {
					chrome.title = title;
				},
				setToolsExpanded: (expanded) => {
					calls.push(`toolsExpanded:${expanded}`);
				},
				setWorkingMessage: (message) => {
					calls.push(`working:${pluginId}:${message ?? "default"}`);
				},
			};
			return {
				close: () => {
					for (const key of owned) {
						statuses.delete(key);
					}
					editors.delete(pluginId);
					inputs.delete(pluginId);
				},
				ui,
			};
		},
		registerShortcut: ({ pluginId }, shortcut, handler) => {
			shortcuts.set(`${pluginId}:${shortcut}`, handler);
			return () => shortcuts.delete(`${pluginId}:${shortcut}`);
		},
	};
	return { calls, chrome, editors, host, inputs, shortcuts, statuses };
};

const createSessionUI = () =>
	createPluginSessionUI({
		getSession: () => ({ executionMode: "interactive" }),
		onPromptEnd: () => undefined,
		onPromptStart: () => undefined,
		onShortcutRegistrationFailure: () => undefined,
	});

const editor: PluginEditorComponent = () => null;
const header: PluginUIHeaderComponent = () => null;

test("a second Plugin learns the editor is taken even while the Session has no view", () => {
	const sessionUI = createSessionUI();
	const view = createHost();

	expect(sessionUI.ui("first", "session").setEditorComponent(editor)).toEqual({
		success: true,
	});
	expect(sessionUI.ui("second", "session").setEditorComponent(editor)).toEqual({
		code: "plugin_ui_contribution_conflict",
		ownerPluginId: "first",
		success: false,
		surface: "editor",
	});

	sessionUI.bind("session", view.host);
	expect([...view.editors.keys()]).toEqual(["first"]);
});

test("a header refused by the host does not hide the Plugin's other UI", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	sessionUI.bind("other-session", view.host);
	sessionUI.ui("first", "other-session").setHeader(header);

	const ui = sessionUI.ui("second", "session");
	expect(ui.setHeader(header)).toEqual({ success: true });
	ui.setStatus("sync", "ready");
	sessionUI.bind("session", view.host);

	expect(view.chrome.header?.pluginId).toBe("first");
	expect(view.statuses.get("second:sync")).toBe("ready");
});

test("returning to a Session restores the title its Plugin set there", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	const leaveFirst = sessionUI.bind("first-session", view.host);
	sessionUI.ui("plugin", "first-session").setTitle("First");
	leaveFirst();
	const leaveSecond = sessionUI.bind("second-session", view.host);
	sessionUI.ui("plugin", "second-session").setTitle("Second");
	leaveSecond();
	expect(view.chrome.title).toBe("Second");

	sessionUI.bind("first-session", view.host);
	expect(view.chrome.title).toBe("First");
});

test("a title or header cleared while the user was away does not linger after they return", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	const leave = sessionUI.bind("session", view.host);
	const ui = sessionUI.ui("plugin", "session");
	ui.setTitle("Working");
	ui.setHeader(header);
	leave();

	ui.setTitle(undefined);
	ui.setHeader(undefined);
	sessionUI.bind("session", view.host);

	expect(view.chrome.title).toBeUndefined();
	expect(view.chrome.header).toBeUndefined();
});

test("a value another Plugin replaced does not come back on return", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	sessionUI.ui("first", "session").setWorkingMessage("First");
	sessionUI.ui("second", "session").setWorkingMessage("Second");
	sessionUI.ui("first", "session").setWorkingMessage(undefined);
	sessionUI.bind("session", view.host)();
	expect(view.calls).toEqual(["working:second:Second"]);

	sessionUI.ui("second", "session").setWorkingMessage(undefined);
	sessionUI.bind("session", view.host);
	expect(view.calls).toEqual(["working:second:Second"]);
});

test("reopening a Session keeps the user's own tool expansion choice", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	const leave = sessionUI.bind("session", view.host);
	sessionUI.ui("plugin", "session").setToolsExpanded(true);
	leave();
	sessionUI.bind("session", view.host);

	expect(view.calls).toEqual(["toolsExpanded:true"]);
});

test("terminal input resumes on return unless the Plugin stopped listening while away", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	const stop = sessionUI
		.ui("plugin", "session")
		.onTerminalInput(() => undefined);
	const leave = sessionUI.bind("session", view.host);
	expect([...view.inputs]).toEqual(["plugin"]);
	leave();
	expect([...view.inputs]).toEqual([]);

	stop();
	sessionUI.bind("session", view.host);
	expect([...view.inputs]).toEqual([]);
});

test("invalid autocomplete triggers fail at the call even while the Session has no view", () => {
	const ui = createSessionUI().ui("plugin", "session");
	expect(() =>
		ui.addAutocompleteProvider((current) => current, {
			triggerCharacters: ["/"],
		})
	).toThrow(TypeError);
});

test("a restarted Session starts clean on the view that is still open", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	const pressed: string[] = [];
	const shortcut = { run: () => pressed.push("run"), shortcut: "ctrl+t" };
	sessionUI.bind("session", view.host);
	const oldUI = sessionUI.ui("plugin", "session");
	oldUI.setStatus("sync", "old");
	sessionUI.activateShortcuts("plugin", "session", [shortcut]);
	const queuedKey = view.shortcuts.get("plugin:ctrl+t");

	sessionUI.closeSession("session");
	oldUI.setStatus("sync", "late");
	queuedKey?.();
	expect([...view.statuses]).toEqual([]);
	expect([...view.shortcuts]).toEqual([]);
	expect(pressed).toEqual([]);

	sessionUI.ui("plugin", "session").setStatus("sync", "new");
	expect(view.statuses.get("plugin:sync")).toBe("new");
});

test("a runtime restarted after a failed reload still reaches the open view", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	sessionUI.bind("session", view.host);
	sessionUI.ui("plugin", "session").setStatus("sync", "before");

	sessionUI.close(["plugin"]);
	expect([...view.statuses]).toEqual([]);
	expect(view.calls).toEqual(["clear:plugin"]);

	sessionUI.ui("plugin", "session").setStatus("sync", "after");
	expect(view.statuses.get("plugin:sync")).toBe("after");
});

test("a released Plugin's UI does not return while other Plugins keep theirs", () => {
	const sessionUI = createSessionUI();
	const view = createHost();
	const released = sessionUI.ui("released", "session");
	released.setStatus("sync", "gone");
	sessionUI.ui("kept", "session").setStatus("sync", "kept");

	sessionUI.release("released", "session");
	released.setStatus("sync", "late");
	sessionUI.bind("session", view.host);

	expect([...view.statuses]).toEqual([["kept:sync", "kept"]]);
});
