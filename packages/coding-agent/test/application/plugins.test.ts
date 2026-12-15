import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { agentIdSchema } from "@wincode/agent-core";
import type { ProviderChatEvent, ProviderChatRequest } from "@wincode/ai";
import {
	type OneShotCompositionInput,
	type OneShotDependencies,
	runJsonMode,
	runPrintMode,
} from "@/modules/application/modes/one-shot";
import type {
	ApplicationContext,
	TextWriter,
} from "@/modules/application/modes/types";
import { createApplicationResourceLoader } from "@/modules/application/resource-loader";
import { runRpc } from "@/modules/application/rpc/runner";
import { loadPlugins } from "@/modules/plugins/loader";
import { unsupportedPluginUI } from "@/modules/plugins/ui/plugin-ui-default";
import {
	DEFAULT_PROVIDER_MODEL_SELECTION,
	normalizeProviderModelSelection,
	type ProviderModelSelection,
} from "@/modules/providers/provider-model-selection";
import { openSessionServices } from "@/modules/sessions/host/session-services";
import { createConfigStore } from "@/shared/config/config-store";
import {
	createFakeProviderCollection,
	createFakeProviderRecorder,
	type FakeProviderStepScript,
} from "../support/e2e-fake-runtime";
import { toolCallId } from "../support/identifiers";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "wincode-plugins-"));
const homeRoot = path.join(root, "home");
const configRoot = path.join(root, "config");
const installedRoot = path.join(root, "installed");
const workspace = path.join(installedRoot, "workspace");
const pluginPath = path.join(workspace, "plugins", "jira.ts");

await Promise.all([
	fs.mkdir(path.dirname(pluginPath), { recursive: true }),
	fs.mkdir(path.join(installedRoot, "node_modules", "@wincode"), {
		recursive: true,
	}),
]);
await fs.symlink(
	path.resolve(import.meta.dir, "../../..", "..", "packages/coding-agent"),
	path.join(installedRoot, "node_modules", "@wincode", "coding-agent"),
	"dir"
);
await fs.symlink(
	path.dirname(Bun.resolveSync("zod", import.meta.dir)),
	path.join(installedRoot, "node_modules", "zod"),
	"dir"
);
const jiraPluginSource = await Bun.file(
	path.join(import.meta.dir, "../fixtures/jira-plugin.ts")
).text();
await Bun.write(pluginPath, jiraPluginSource);
await Bun.write(
	path.join(workspace, ".wincode", "settings.json"),
	JSON.stringify({ plugins: ["../plugins/jira.ts"] })
);

const configRuntime = {
	configStore: createConfigStore({
		homeRoot,
		trustedProjectRoots: [],
	}),
	cwd: workspace,
	homeRoot,
	workspace,
};

const createConfigRuntime = (workspaceRoot: string, userHomeRoot: string) => ({
	configStore: createConfigStore({
		homeRoot: userHomeRoot,
		trustedProjectRoots: [],
	}),
	cwd: workspaceRoot,
	homeRoot: userHomeRoot,
	workspace: workspaceRoot,
});

const commandPluginSource = (
	pluginId: string,
	commandName: string,
	result: string
): string => `
export default async (api) => {
	const plugin = api.definePlugin({ id: ${JSON.stringify(pluginId)} });
	plugin.registerCommand({
		description: "Plugin fixture command.",
		handler: async () => ${JSON.stringify(result)},
		name: ${JSON.stringify(commandName)},
	});
};
`;

afterAll(async () => {
	await fs.rm(root, { force: true, recursive: true });
});

test("file Plugin Tool scheduling declarations survive loading and invalid modes are rejected", async () => {
	const schedulingPath = path.join(workspace, "plugins", "scheduling.ts");
	await Bun.write(
		schedulingPath,
		`
		export default (api) => {
			const plugin = api.definePlugin({ id: "scheduling" });
			for (const executionMode of ["sequential", "parallel"]) {
				plugin.registerTool({ name: executionMode, description: "Scheduling fixture.", executionMode,
					inputSchema: { jsonSchema: { type: "object" } },
					handler: async () => ({ type: "success", output: "done" }) });
			}
		};
	`
	);
	const runtime = await loadPlugins({
		cliPaths: [schedulingPath],
		config: configRuntime,
	});
	try {
		expect(
			runtime
				.getToolDescriptors("scheduling-session")
				.map(({ executionMode }) => executionMode)
		).toEqual(["sequential", "parallel"]);
	} finally {
		await runtime.shutdown();
	}
	const invalidPath = path.join(workspace, "plugins", "invalid-scheduling.ts");
	await Bun.write(
		invalidPath,
		`
		export default (api) => {
			api.definePlugin({ id: "scheduling" }).registerTool({ name: "invalid", description: "Invalid scheduling.", executionMode: "sometimes",
				inputSchema: { jsonSchema: { type: "object" } }, handler: async () => ({ type: "success", output: "unexpected" }) });
		};
	`
	);
	const invalid = await loadPlugins({
		cliPaths: [invalidPath],
		config: configRuntime,
	});
	try {
		expect(invalid.getToolDescriptors("scheduling-session")).toEqual([]);
		expect(invalid.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					sourcePath: invalidPath,
					message: expect.stringContaining("Plugin Tool registrations require"),
				}),
			])
		);
	} finally {
		await invalid.shutdown();
	}
});

test("rejects JavaScript paths before evaluating them as Plugins", async () => {
	const javascriptPath = path.join(workspace, "plugins", "not-typescript.js");
	await Bun.write(javascriptPath, 'throw new Error("JavaScript Plugin ran");');

	const runtime = await loadPlugins({
		cliPaths: ["plugins/not-typescript.js"],
		config: configRuntime,
	});

	expect(runtime.getToolDescriptors("session-a")).toEqual([]);
	expect(runtime.getCommands()).toEqual([]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: expect.stringContaining("TypeScript file"),
				sourcePath: javascriptPath,
			}),
		])
	);
	await runtime.shutdown();
});

test("reloading a file Plugin refreshes local imports and preserves package dependencies", async () => {
	const nestedPluginDirectory = path.join(workspace, "plugins", "nested");
	const nestedPluginPath = path.join(nestedPluginDirectory, "reload.ts");
	const helperPath = path.join(workspace, "plugins", "shared-helper.ts");
	const dependencyDirectory = path.join(
		installedRoot,
		"node_modules",
		"reload-cache-probe"
	);
	await fs.mkdir(nestedPluginDirectory, { recursive: true });
	await fs.mkdir(dependencyDirectory, { recursive: true });
	await Bun.write(helperPath, 'export const version = "helper-v1";');
	await Bun.write(
		path.join(dependencyDirectory, "index.js"),
		'module.exports = { version: "dependency-v1" };'
	);
	await Bun.write(
		nestedPluginPath,
		`import { version as helperVersion } from "../shared-helper.ts";
		import dependency from "reload-cache-probe";
		export default (api) => {
			const plugin = api.definePlugin({ id: "reload_cache_probe" });
			plugin.registerResource("versions", {
				helperVersion,
				dependencyVersion: dependency.version,
			});
		};`
	);

	let runtime = await loadPlugins({
		cliPaths: [nestedPluginPath],
		config: configRuntime,
	});
	try {
		expect(
			runtime.getResource<{
				helperVersion: string;
				dependencyVersion: string;
			}>("reload_cache_probe", "versions")
		).toEqual({
			helperVersion: "helper-v1",
			dependencyVersion: "dependency-v1",
		});
		await runtime.shutdown();
		await Bun.write(helperPath, 'export const version = "helper-v2";');
		await Bun.write(
			path.join(dependencyDirectory, "index.js"),
			'module.exports = { version: "dependency-v2" };'
		);
		runtime = await loadPlugins({
			cliPaths: [nestedPluginPath],
			config: configRuntime,
			reloadFileModules: true,
		});
		expect(
			runtime.getResource<{
				helperVersion: string;
				dependencyVersion: string;
			}>("reload_cache_probe", "versions")
		).toEqual({
			helperVersion: "helper-v2",
			dependencyVersion: "dependency-v1",
		});
	} finally {
		await runtime.shutdown();
	}
});

test("reloading one Plugin refreshes a local helper already cached by another Plugin", async () => {
	const helperPath = path.join(installedRoot, "shared-preloaded-helper.ts");
	const firstPluginPath = path.join(workspace, "plugins", "shared-first.ts");
	const secondPluginPath = path.join(workspace, "plugins", "shared-second.ts");
	await Bun.write(helperPath, 'export const version = "shared-v1";');
	for (const [pluginPath, pluginId] of [
		[firstPluginPath, "shared_first"],
		[secondPluginPath, "shared_second"],
	] as const) {
		await Bun.write(
			pluginPath,
			`import { version } from "../../shared-preloaded-helper.ts";
			export default (api) => {
				const plugin = api.definePlugin({ id: ${JSON.stringify(pluginId)} });
				plugin.registerResource("version", version);
			};`
		);
	}

	let runtime = await loadPlugins({
		cliPaths: [firstPluginPath, secondPluginPath],
		config: configRuntime,
		distributionPlugins: [],
	});
	try {
		expect(runtime.getResource<string>("shared_second", "version")).toBe(
			"shared-v1"
		);
		await runtime.shutdown();
		await Bun.write(helperPath, 'export const version = "shared-v2";');
		runtime = await loadPlugins({
			cliPaths: [secondPluginPath],
			config: configRuntime,
			distributionPlugins: [],
			reloadFileModules: true,
		});
		expect(runtime.getResource<string>("shared_second", "version")).toBe(
			"shared-v2"
		);
	} finally {
		await runtime.shutdown();
	}
});

test("reload refreshes an enabled Plugin's helper cached by the previous Plugin set", async () => {
	const helperPath = path.join(installedRoot, "newly-enabled-helper.ts");
	const previousPluginPath = path.join(workspace, "plugins", "cache-owner.ts");
	const enabledPluginPath = path.join(workspace, "plugins", "newly-enabled.ts");
	await Bun.write(helperPath, 'export const version = "cached-v1";');
	for (const [pluginPath, pluginId] of [
		[previousPluginPath, "cache_owner"],
		[enabledPluginPath, "newly_enabled"],
	] as const) {
		await Bun.write(
			pluginPath,
			`import { version } from "../../newly-enabled-helper.ts";
			export default (api) => {
				const plugin = api.definePlugin({ id: ${JSON.stringify(pluginId)} });
				plugin.registerResource("version", version);
			};`
		);
	}

	let runtime = await loadPlugins({
		cliPaths: [previousPluginPath],
		config: configRuntime,
		distributionPlugins: [],
	});
	try {
		expect(runtime.getResource<string>("cache_owner", "version")).toBe(
			"cached-v1"
		);
		await runtime.shutdown();
		await Bun.write(helperPath, 'export const version = "cached-v2";');
		runtime = await loadPlugins({
			cliPaths: [enabledPluginPath],
			config: configRuntime,
			distributionPlugins: [],
			reloadFileModules: true,
		});
		expect(runtime.getResource<string>("newly_enabled", "version")).toBe(
			"cached-v2"
		);
	} finally {
		await runtime.shutdown();
	}
});

test("file Plugins expose generic resources to host UI integrations", async () => {
	const resourcePath = path.join(workspace, "plugins", "resource.ts");
	await Bun.write(
		resourcePath,
		`export default async (api) => {
			const plugin = api.definePlugin({ id: "resource_fixture" });
			plugin.registerResource("service", { state: "ready" });
		};`
	);
	const runtime = await loadPlugins({
		cliPaths: [resourcePath],
		config: configRuntime,
	});
	expect(runtime.diagnostics).toEqual([]);
	expect(runtime.getLoadedPlugins()).toEqual([
		{ id: "resource_fixture", sourcePath: resourcePath },
	]);

	expect(
		runtime.getResource<{ state: string }>("resource_fixture", "service")
	).toEqual({
		state: "ready",
	});
	await runtime.shutdown();
});

test("discarding a deferred Plugin candidate does not run process cleanup hooks", async () => {
	const candidatePath = path.join(workspace, "plugins", "deferred.ts");
	const missingPath = path.join(workspace, "plugins", "missing.ts");
	const shutdownMarker = path.join(workspace, "deferred-shutdown-marker");
	await Bun.write(
		candidatePath,
		`export default (api) => {
			const plugin = api.definePlugin({ id: "deferred_candidate" });
			plugin.onShutdown(async () => {
				await Bun.write(${JSON.stringify(shutdownMarker)}, "called");
			});
		};`
	);
	const reloadConfigRuntime = createConfigRuntime(workspace, configRoot);
	const currentPluginRuntime = await loadPlugins({
		cliPaths: [],
		config: reloadConfigRuntime,
		distributionPlugins: [],
	});
	const resourceLoader = createApplicationResourceLoader(
		{
			cwd: workspace,
			disabledPluginIds: [],
			mode: "interactive",
			pluginPaths: [candidatePath, missingPath],
			trustSnapshot: { decisions: [], override: "deny" },
		},
		{
			distributionPlugins: [],
			homeRoot,
			userDataDir: path.join(root, "trust-data"),
		}
	);

	try {
		const result = await resourceLoader.reload({
			current: {
				configRuntime: reloadConfigRuntime,
				pluginRuntime: currentPluginRuntime,
			},
		});

		expect(result.pluginRuntime).toBe(currentPluginRuntime);
		expect(result.pluginRuntimeChanged).toBe(false);
		expect(await Bun.file(shutdownMarker).exists()).toBe(false);
	} finally {
		await currentPluginRuntime.shutdown();
	}
});

test("a failed Plugin replacement keeps the active Plugins", async () => {
	const trustedWorkspace = path.join(root, "trusted-reload-workspace");
	await fs.mkdir(trustedWorkspace, { recursive: true });
	await Bun.write(
		path.join(trustedWorkspace, ".wincode", "settings.json"),
		"{}"
	);
	const trustedRoot = await fs.realpath(trustedWorkspace);
	const currentConfigRuntime = {
		configStore: createConfigStore({
			homeRoot,
			trustedProjectRoots: [trustedRoot],
		}),
		cwd: trustedWorkspace,
		homeRoot,
		trustedProjectRoots: [trustedRoot],
		workspace: trustedWorkspace,
	};
	const currentPluginRuntime = await loadPlugins({
		cliPaths: [],
		config: currentConfigRuntime,
		distributionPlugins: [],
	});
	const resourceLoader = createApplicationResourceLoader(
		{
			cwd: trustedWorkspace,
			disabledPluginIds: [],
			mode: "interactive",
			pluginPaths: [path.join(trustedWorkspace, "missing-plugin.ts")],
			trustSnapshot: { decisions: [], override: "trust" },
		},
		{
			distributionPlugins: [],
			homeRoot,
			userDataDir: path.join(root, "trusted-reload-user-data"),
		}
	);

	try {
		const result = await resourceLoader.reload({
			current: {
				configRuntime: currentConfigRuntime,
				pluginRuntime: currentPluginRuntime,
			},
		});

		expect(result.pluginRuntime).toBe(currentPluginRuntime);
		expect(result.pluginRuntimeChanged).toBe(false);
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				message: expect.stringContaining("active Plugin set was kept"),
				resource: "Plugin",
			})
		);
	} finally {
		await currentPluginRuntime.shutdown();
	}
});

test("failed Plugin initialization does not shut down process resources before start", async () => {
	let startCount = 0;
	let shutdownCount = 0;
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				id: "failed_resource",
				factory: async (api) => {
					const plugin = api.definePlugin({ id: "failed_resource" });
					plugin.registerResource("service", { state: "initializing" });
					plugin.onStart(() => {
						startCount += 1;
					});
					plugin.onShutdown(() => {
						shutdownCount += 1;
					});
					throw new Error("initialization failed");
				},
			},
		],
		cliPaths: [],
		config: configRuntime,
	});

	expect(startCount).toBe(0);
	expect(shutdownCount).toBe(0);
	expect(runtime.getResource("failed_resource", "service")).toBeUndefined();
	await runtime.shutdown();
	expect(shutdownCount).toBe(0);
});

test("Plugin Agent registrations preserve a supported ThinkingLevel", async () => {
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				id: "thinking_level_agent",
				factory: (api) => {
					const plugin = api.definePlugin({
						id: "thinking_level_agent",
					});
					plugin.registerAgent({
						agent: {
							description: "Agent with a selected thinking level.",
							displayName: "Thinking Level Agent",
							id: agentIdSchema.parse("thinking-level-agent"),
							instructions: "Run a delegated task.",
							role: "subagent",
						},
						thinkingLevel: "high",
						model: "openai/gpt-5.6-luna",
						source: {
							path: "package/agents/thinking-level-agent.md",
							scope: "package",
						},
					});
				},
			},
		],
		cliPaths: [],
		config: configRuntime,
	});
	try {
		expect(runtime.getAgentRegistrations()).toMatchObject([
			{ thinkingLevel: "high" },
		]);
	} finally {
		await runtime.shutdown();
	}
});

test("Plugin commands can change the focused composer selection for later Submissions", async () => {
	const selectedModels: ProviderModelSelection[] = [];
	const selectedThinkingLevels: string[] = [];
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				id: "prompt_selection",
				factory: (api) => {
					const plugin = api.definePlugin({ id: "prompt_selection" });
					plugin.registerCommand({
						description: "Set the focused composer selection.",
						name: "select_fast_model",
						handler: async () => {
							const modelSelected = await api.setModel(
								DEFAULT_PROVIDER_MODEL_SELECTION
							);
							api.setThinkingLevel("high");
							return modelSelected
								? "selection updated"
								: "selection unavailable";
						},
					});
				},
			},
		],
		cliPaths: [],
		config: configRuntime,
	});
	const unbind = runtime.bindPromptSelectionTarget({
		setModel: async (model) => {
			const normalized = normalizeProviderModelSelection(model);
			if (normalized !== null) {
				selectedModels.push(normalized);
			}
			return true;
		},
		setThinkingLevel: (level) => {
			if (level !== undefined) {
				selectedThinkingLevels.push(level);
			}
		},
	});

	try {
		await expect(
			runtime.executeCommand("prompt_selection", "select_fast_model", {
				argument: "",
				sessionId: "focused-session",
				workspace,
			})
		).resolves.toBe("selection updated");
		expect(selectedModels).toEqual([DEFAULT_PROVIDER_MODEL_SELECTION]);
		expect(selectedThinkingLevels).toEqual(["high"]);
	} finally {
		unbind();
		await runtime.shutdown();
	}
});

test("Plugin model selection returns false when no interactive composer is bound", async () => {
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				id: "prompt_selection_unbound",
				factory: (api) => {
					const plugin = api.definePlugin({ id: "prompt_selection_unbound" });
					plugin.registerCommand({
						description: "Attempt to set the model without a composer.",
						name: "select_model",
						handler: async () =>
							String(await api.setModel(DEFAULT_PROVIDER_MODEL_SELECTION)),
					});
				},
			},
		],
		cliPaths: [],
		config: configRuntime,
	});

	try {
		await expect(
			runtime.executeCommand("prompt_selection_unbound", "select_model", {
				argument: "",
				workspace,
			})
		).resolves.toBe("false");
	} finally {
		await runtime.shutdown();
	}
});

test("required distribution failure skips process hooks for unstarted Plugins", async () => {
	let shutdownCount = 0;
	let startCount = 0;
	const loading = loadPlugins({
		bundledPlugins: [
			{
				id: "loaded_before_missing_distribution",
				factory: (api) => {
					const plugin = api.definePlugin({
						id: "loaded_before_missing_distribution",
					});
					plugin.onStart(() => {
						startCount += 1;
					});
					plugin.onShutdown(() => {
						shutdownCount += 1;
					});
				},
			},
		],
		cliPaths: [],
		config: configRuntime,
		distributionPlugins: [
			{
				id: "missing_required",
				specifier: "@wincode/__missing_required_plugin_fixture__",
			},
		],
	});

	await expect(loading).rejects.toThrow(
		"Required distributed Plugin 'missing_required'"
	);
	expect(startCount).toBe(0);
	expect(shutdownCount).toBe(0);
});

test("required distribution identity mismatch skips cleanup for its unstarted draft", async () => {
	const cleanupMarker = path.join(workspace, "mismatched-plugin-cleanup");
	await fs.rm(cleanupMarker, { force: true });
	const loading = loadPlugins({
		cliPaths: [],
		config: configRuntime,
		distributionPlugins: [
			{
				id: "expected_distribution_id",
				specifier: path.resolve(
					import.meta.dir,
					"../fixtures/mismatched-distribution-plugin.ts"
				),
			},
		],
	});

	await expect(loading).rejects.toThrow("actual_distribution_id");
	expect(await Bun.file(cleanupMarker).exists()).toBe(false);
});

test("disabled default Plugins are skipped before loading without vetoing file paths", async () => {
	const disabledWorkspace = path.join(
		installedRoot,
		"disabled-plugin-workspace"
	);
	const disabledConfigRoot = path.join(root, "disabled-plugin-home");
	const pluginDirectory = path.join(disabledWorkspace, "plugins");
	const configuredPluginPath = path.join(pluginDirectory, "jira.ts");
	await fs.mkdir(pluginDirectory, { recursive: true });
	await fs.mkdir(disabledConfigRoot, { recursive: true });
	await Bun.write(
		configuredPluginPath,
		commandPluginSource("jira", "explicit_file_plugin", "File Plugin loaded.")
	);
	await Bun.write(
		path.join(disabledConfigRoot, ".wincode", "settings.json"),
		JSON.stringify({ disabledPlugins: ["jira", "disabled_factory"] })
	);

	let disabledFactoryCalled = false;
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				id: "disabled_factory",
				factory: async (api) => {
					disabledFactoryCalled = true;
					api.definePlugin({ id: "disabled_factory" });
				},
			},
		],
		cliPaths: [configuredPluginPath],
		config: createConfigRuntime(disabledWorkspace, disabledConfigRoot),
		distributionPlugins: [
			{
				id: "jira",
				specifier: "@wincode/__must_not_resolve_disabled_distribution__",
			},
		],
	});

	expect(disabledFactoryCalled).toBe(false);
	expect(runtime.getCommands()).toMatchObject([
		{ name: "explicit_file_plugin", pluginId: "jira" },
	]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message:
					"Default Plugin 'disabled_factory' was explicitly disabled before loading.",
			}),
			expect.objectContaining({
				message:
					"Default Plugin 'jira' was explicitly disabled before loading.",
			}),
		])
	);
	await runtime.shutdown();
});

test("trusted project configuration loads its explicitly selected Plugin", async () => {
	const trustedConfigRuntime = {
		configStore: createConfigStore({
			homeRoot,
			trustedProjectRoots: [workspace],
		}),
		cwd: workspace,
		homeRoot,
		workspace,
	};
	const runtime = await loadPlugins({
		cliPaths: [],
		config: trustedConfigRuntime,
	});

	expect(
		runtime.getToolDescriptors("session-a").map(({ name }) => name)
	).toEqual(["plugin_jira_search_issues"]);
	expect(runtime.getCommands().map(({ name }) => name)).toEqual(["open-issue"]);
	expect(runtime.diagnostics).toEqual([]);
	await runtime.shutdown();
});

test("loads an explicitly enabled Plugin and continues after a missing path", async () => {
	const runtime = await loadPlugins({
		cliPaths: ["plugins/missing.ts", "plugins/jira.ts"],
		config: configRuntime,
	});

	expect(
		runtime.getToolDescriptors("session-a").map(({ name }) => name)
	).toEqual(["plugin_jira_search_issues"]);
	expect(runtime.getCommands().map(({ name }) => name)).toEqual(["open-issue"]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: expect.stringContaining("Could not load Plugin"),
				sourcePath: path.join(workspace, "plugins/missing.ts"),
			}),
		])
	);
	await runtime.shutdown();
});

test("CLI Plugin paths win when a configured path declares the same stable identifier", async () => {
	const precedenceWorkspace = path.join(installedRoot, "precedence-workspace");
	const pluginsDirectory = path.join(precedenceWorkspace, "plugins");
	const cliPath = path.join(pluginsDirectory, "explicit.ts");
	const configuredPath = path.join(pluginsDirectory, "configured.ts");
	const precedenceConfigRoot = path.join(root, "precedence-config");
	await fs.mkdir(pluginsDirectory, { recursive: true });
	await fs.mkdir(precedenceConfigRoot, { recursive: true });
	await Bun.write(
		cliPath,
		commandPluginSource("stable_jira", "cli_action", "CLI Plugin won.")
	);
	await Bun.write(
		configuredPath,
		commandPluginSource(
			"stable_jira",
			"configured_action",
			"Configured Plugin lost."
		)
	);
	await Bun.write(
		path.join(precedenceConfigRoot, ".wincode", "settings.json"),
		JSON.stringify({ plugins: [configuredPath] })
	);

	const runtime = await loadPlugins({
		cliPaths: [path.relative(precedenceWorkspace, cliPath)],
		config: createConfigRuntime(precedenceWorkspace, precedenceConfigRoot),
	});

	expect(runtime.getCommands()).toMatchObject([
		{
			name: "cli_action",
			pluginId: "stable_jira",
			sourcePath: cliPath,
		},
	]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: expect.stringContaining("Duplicate Plugin Identifier"),
				sourcePath: configuredPath,
			}),
		])
	);
	await runtime.shutdown();
});

test("trusted project Plugins win Identifier collisions by source-class precedence", async () => {
	const precedenceWorkspace = path.join(
		installedRoot,
		"user-project-precedence"
	);
	const projectPlugins = path.join(precedenceWorkspace, "plugins");
	const userPlugins = path.join(root, "user-selected-plugins");
	const userConfigRoot = path.join(root, "user-project-precedence-config");
	const userPath = path.join(userPlugins, "user.ts");
	const projectPath = path.join(projectPlugins, "project.ts");
	await Promise.all([
		fs.mkdir(projectPlugins, { recursive: true }),
		fs.mkdir(userPlugins, { recursive: true }),
		fs.mkdir(userConfigRoot, { recursive: true }),
	]);
	await Promise.all([
		Bun.write(
			userPath,
			commandPluginSource("same_id", "user_lost", "User lost.")
		),
		Bun.write(
			projectPath,
			commandPluginSource("same_id", "project_won", "Project won.")
		),
		Bun.write(
			path.join(userConfigRoot, ".wincode", "settings.json"),
			JSON.stringify({ plugins: [userPath] })
		),
		Bun.write(
			path.join(precedenceWorkspace, ".wincode", "settings.json"),
			JSON.stringify({ plugins: ["../plugins/project.ts"] })
		),
	]);
	const configRuntime = {
		configStore: createConfigStore({
			homeRoot: userConfigRoot,
			trustedProjectRoots: [precedenceWorkspace],
		}),
		cwd: precedenceWorkspace,
		homeRoot: userConfigRoot,
		workspace: precedenceWorkspace,
	};
	const runtime = await loadPlugins({ cliPaths: [], config: configRuntime });

	expect(runtime.getCommands()).toMatchObject([
		{ name: "project_won", pluginId: "same_id", sourcePath: projectPath },
	]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: expect.stringContaining("Duplicate Plugin Identifier"),
				sourcePath: userPath,
			}),
		])
	);
	await runtime.shutdown();
});

test("trusted project settings can disable a distribution Plugin before its package loads", async () => {
	const disabledWorkspace = path.join(
		installedRoot,
		"project-disabled-distribution"
	);
	const configRootPath = path.join(root, "project-disabled-config");
	await Promise.all([
		fs.mkdir(disabledWorkspace, { recursive: true }),
		fs.mkdir(configRootPath, { recursive: true }),
	]);
	await Promise.all([
		Bun.write(
			path.join(disabledWorkspace, ".wincode", "settings.json"),
			JSON.stringify({ disabledPlugins: ["mcp"] })
		),
		Bun.write(
			path.join(configRootPath, ".wincode", "settings.json"),
			JSON.stringify({})
		),
	]);
	const configRuntime = {
		configStore: createConfigStore({
			homeRoot,
			trustedProjectRoots: [disabledWorkspace],
		}),
		cwd: disabledWorkspace,
		homeRoot,
		workspace: disabledWorkspace,
	};
	const runtime = await loadPlugins({
		cliPaths: [],
		config: configRuntime,
		distributionPlugins: [
			{
				id: "mcp",
				specifier: "@wincode/__must_not_load_project_disabled_mcp__",
			},
		],
	});

	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: "Default Plugin 'mcp' was explicitly disabled before loading.",
			}),
		])
	);
	await runtime.shutdown();
});

test("a caught registration collision preserves earlier tools and later Plugins still load", async () => {
	const atomicWorkspace = path.join(installedRoot, "atomic-workspace");
	const pluginsDirectory = path.join(atomicWorkspace, "plugins");
	const configRootPath = path.join(root, "atomic-config");
	await fs.mkdir(pluginsDirectory, { recursive: true });
	const healthyPath = path.join(pluginsDirectory, "healthy.ts");
	const collidingPath = path.join(pluginsDirectory, "collision.ts");
	const failedPath = path.join(pluginsDirectory, "failure.ts");
	const laterPath = path.join(pluginsDirectory, "later.ts");
	await Promise.all([
		Bun.write(
			healthyPath,
			commandPluginSource("healthy", "lookup_issue168", "Healthy Plugin.")
		),
		Bun.write(
			collidingPath,
			`import { z } from "zod";
export default (api) => {
	const plugin = api.definePlugin({ id: "colliding" });
	plugin.registerTool({
		description: "Must not leak from an invalid Plugin.",
		handler: () => "leaked",
		inputSchema: z.object({}),
		name: "leaked_tool",
	});
	try {
		plugin.registerCommand({
			description: "Collides with an active command.",
			handler: () => "collision",
			name: "lookup_issue168",
		});
	} catch {
		// The failed call must not discard the earlier valid tool registration.
	}
};`
		),
		Bun.write(
			failedPath,
			`export default async (api) => {
	const plugin = api.definePlugin({ id: "failed" });
	plugin.registerCommand({
		description: "Must not publish after factory failure.",
		handler: () => "failed",
		name: "failed_issue168",
	});
	throw new Error("fixture factory failure");
};`
		),
		Bun.write(
			laterPath,
			commandPluginSource("later", "later_issue168", "Later Plugin.")
		),
	]);

	const runtime = await loadPlugins({
		cliPaths: [
			path.relative(atomicWorkspace, healthyPath),
			path.relative(atomicWorkspace, collidingPath),
			path.relative(atomicWorkspace, failedPath),
			path.relative(atomicWorkspace, laterPath),
		],
		config: createConfigRuntime(atomicWorkspace, configRootPath),
	});

	expect(runtime.getCommands().map(({ name }) => name)).toEqual([
		"lookup_issue168",
		"later_issue168",
	]);
	expect(runtime.getToolDescriptors("session")).toMatchObject([
		expect.objectContaining({
			name: "plugin_colliding_leaked_tool",
		}),
	]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: expect.stringContaining("collides with an active command"),
				sourcePath: collidingPath,
			}),
			expect.objectContaining({
				message: expect.stringContaining("Plugin factory failed"),
				sourcePath: failedPath,
			}),
		])
	);
	await runtime.shutdown();
});

test("a Plugin Command registered by a factory offers its argument completions", async () => {
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				factory: (api) => {
					api.definePlugin({ id: "completing" }).registerCommand({
						description: "Open a project.",
						getArgumentCompletions: () => [{ label: "Alpha", value: "alpha" }],
						handler: () => "opened",
						name: "open_project",
					});
				},
				id: "completing",
			},
		],
		cliPaths: [],
		config: createConfigRuntime(workspace, configRoot),
	});

	try {
		const command = runtime
			.getCommands()
			.find(({ name }) => name === "open_project");
		expect(command?.getArgumentCompletions).toBeFunction();
	} finally {
		await runtime.shutdown();
	}
});

test("built-in and Custom Command names win over colliding Plugin Commands", async () => {
	const collisionWorkspace = path.join(
		installedRoot,
		"command-collision-workspace"
	);
	const pluginsDirectory = path.join(collisionWorkspace, "plugins");
	const customCommandsDirectory = path.join(
		collisionWorkspace,
		".wincode",
		"commands"
	);
	const configRootPath = path.join(root, "command-collision-config");
	await Promise.all([
		fs.mkdir(pluginsDirectory, { recursive: true }),
		fs.mkdir(customCommandsDirectory, { recursive: true }),
		fs.mkdir(configRootPath, { recursive: true }),
	]);
	const builtinCollisionPath = path.join(
		pluginsDirectory,
		"builtin-collision.ts"
	);
	const customCollisionPath = path.join(
		pluginsDirectory,
		"custom-collision.ts"
	);
	const acceptedPath = path.join(pluginsDirectory, "accepted.ts");
	await Promise.all([
		Bun.write(
			builtinCollisionPath,
			commandPluginSource(
				"builtin_collision",
				"settings",
				"Must not replace built-in."
			)
		),
		Bun.write(
			customCollisionPath,
			commandPluginSource(
				"custom_collision",
				"reserved_action",
				"Must not replace custom."
			)
		),
		Bun.write(
			acceptedPath,
			commandPluginSource("accepted", "accepted_action", "Accepted Plugin.")
		),
		Bun.write(
			path.join(customCommandsDirectory, "reserved_action.md"),
			"---\ndescription: Existing command\n---\nKeep this command name."
		),
	]);

	const runtime = await loadPlugins({
		cliPaths: [
			path.relative(collisionWorkspace, builtinCollisionPath),
			path.relative(collisionWorkspace, customCollisionPath),
			path.relative(collisionWorkspace, acceptedPath),
		],
		config: createConfigRuntime(collisionWorkspace, configRootPath),
	});

	expect(runtime.getCommands().map(({ name }) => name)).toEqual([
		"accepted_action",
	]);
	expect(runtime.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				message: expect.stringContaining("collides with an active command"),
				sourcePath: builtinCollisionPath,
			}),
			expect.objectContaining({
				message: expect.stringContaining(
					"skipped because a custom command uses the same name"
				),
				sourcePath: customCollisionPath,
			}),
		])
	);
	await runtime.shutdown();
});

test("a Plugin whose factory failed cannot keep registering afterwards", async () => {
	let registerLate: (() => void) | undefined;
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				factory: (api) => {
					const plugin = api.definePlugin({ id: "failed_factory" });
					registerLate = () => plugin.unregisterTool("late");
					throw new Error("fixture failure");
				},
				id: "failed_factory",
			},
		],
		cliPaths: [],
		config: createConfigRuntime(workspace, configRoot),
	});

	try {
		expect(registerLate).toThrow("Plugin registration is closed.");
	} finally {
		await runtime.shutdown();
	}
});

test("a Session command colliding with a Custom Command is skipped without failing the hook", async () => {
	const skipWorkspace = path.join(installedRoot, "session-command-skip");
	await Bun.write(
		path.join(skipWorkspace, ".wincode", "commands", "deploy.md"),
		"---\ndescription: User command\n---\nDeploy."
	);
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				factory: (api) => {
					api
						.definePlugin({ id: "session_commands" })
						.onSessionStart((_context, scope) => {
							for (const name of ["deploy", "after_deploy"]) {
								scope.registerCommand({
									description: name,
									handler: () => name,
									name,
								});
							}
						});
				},
				id: "session_commands",
			},
		],
		cliPaths: [],
		config: createConfigRuntime(skipWorkspace, configRoot),
	});

	try {
		await runtime.startSession({
			sessionId: "skip-session",
			workspace: skipWorkspace,
		});

		expect(runtime.getCommands("skip-session").map(({ name }) => name)).toEqual(
			["after_deploy"]
		);
		expect(runtime.diagnostics).toEqual([
			expect.objectContaining({
				message: expect.stringContaining(
					"skipped because a custom command uses the same name"
				),
			}),
		]);
	} finally {
		await runtime.shutdown();
	}
});

test("RPC Mode returns Plugin Tool results through JSON-RPC without polluting stdout", async () => {
	const pluginRuntime = await loadPlugins({
		cliPaths: ["plugins/jira.ts"],
		config: configRuntime,
	});
	const recorder = createFakeProviderRecorder();
	let steps = 0;
	const script: FakeProviderStepScript = async function* (
		request: ProviderChatRequest
	): AsyncGenerator<ProviderChatEvent> {
		steps += 1;
		const results = request.messages
			.flatMap(({ content }) => content)
			.filter((part) => part.type === "tool-result");
		if (results.length > 0) {
			yield { delta: "Found WCO-12.", type: "text-delta" };
		} else {
			yield {
				input: { query: "WCO-12" },
				toolCallId: toolCallId("rpc-jira-search-call"),
				toolName: "plugin_jira_search_issues",
				type: "tool-call",
			};
		}
		yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
		yield { type: "finish" };
	};
	recorder.stepScript = script;
	const assembly = await openSessionServices({
		policy: {
			cwd: workspace,
			databasePath: path.join(workspace, "plugin-rpc.sqlite"),
			workspace,
		},
		sources: {
			configRuntime: () => configRuntime,
			createProviderCollection: () => createFakeProviderCollection(recorder),
			pluginRuntime: () => pluginRuntime,
		},
	});
	const initialized = Promise.withResolvers<void>();
	const completed = Promise.withResolvers<void>();
	const stdoutFrames: string[] = [];
	let toolResultReturned = false;
	const stdout = {
		write(text: string): undefined {
			stdoutFrames.push(text);
			const frame = JSON.parse(text) as {
				id?: string;
				method?: string;
				params?: { state?: { status?: string } };
			};
			if (frame.id === "initialize") {
				initialized.resolve();
			}
			if (
				steps > 1 &&
				frame.method === "session/stateChanged" &&
				frame.params?.state?.status === "idle"
			) {
				toolResultReturned = true;
				completed.resolve();
			}
			return;
		},
	};
	let stderrText = "";
	const stderr = {
		write(text: string): undefined {
			stderrText += text;
			return;
		},
	};
	const request = (
		id: string,
		method: string,
		params: Record<string, unknown>
	): string => JSON.stringify({ id, jsonrpc: "2.0", method, params });
	const input = (async function* (): AsyncGenerator<Uint8Array> {
		yield new TextEncoder().encode(
			`${request("initialize", "initialize", {
				capabilities: {},
				clientInfo: { name: "plugin-rpc-test" },
				cwd: workspace,
				protocolVersion: 4,
			})}\n`
		);
		await initialized.promise;
		yield new TextEncoder().encode(
			`${request("create", "session/create", {
				initialSubmission: { text: "Search Jira for WCO-12." },
				selection: {
					agentId: "build",
					model: { modelId: "gpt-5.6-luna", providerId: "openai" },
				},
			})}\n`
		);
		await completed.promise;
		yield new TextEncoder().encode(
			`${request("shutdown", "server/shutdown", {})}\n`
		);
	})();

	try {
		const exitCode = await runRpc({
			composeServices: async () => assembly,
			configRuntime,
			input,
			pluginRuntime,
			stderr,
			stdout,
		});

		expect(exitCode).toBe(0);
		expect(toolResultReturned).toBe(true);
		expect(stderrText).toBe("");
		expect(stdoutFrames.join("")).toContain('"query":"WCO-12"');
		expect(stdoutFrames.join("")).toContain("Found WCO-12.");
	} finally {
		await assembly.shutdown();
		await pluginRuntime.shutdown();
	}
});

const captureText = (): { text: string; writer: TextWriter } => {
	let text = "";
	return {
		get text() {
			return text;
		},
		writer: {
			write: (chunk: string) => {
				text += chunk;
			},
		},
	};
};

const runPluginToolInOneShot = async (
	format: "json" | "print",
	pluginRuntime: NonNullable<ApplicationContext["pluginRuntime"]>
) => {
	const recorder = createFakeProviderRecorder();
	const visibleTools: string[][] = [];
	const mappedToolResults: string[] = [];
	let steps = 0;
	const script: FakeProviderStepScript = async function* (
		request: ProviderChatRequest
	): AsyncGenerator<ProviderChatEvent> {
		steps += 1;
		visibleTools.push((request.tools ?? []).map(({ name }) => name));
		const results = request.messages
			.flatMap(({ content }) => content)
			.filter((part) => part.type === "tool-result");
		if (results.length > 0) {
			mappedToolResults.push(JSON.stringify(results));
			yield { delta: "Found WCO-12.", type: "text-delta" };
		} else {
			yield {
				input: { query: "WCO-12" },
				toolCallId: toolCallId("jira-search-call"),
				toolName: "plugin_jira_search_issues",
				type: "tool-call",
			};
		}
		yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
		yield { type: "finish" };
	};
	recorder.stepScript = script;
	const composeServices: OneShotDependencies["composeServices"] = async ({
		configRuntime: modeConfigRuntime,
		cwd,
		pluginRuntime: modePluginRuntime,
		workspace: modeWorkspace,
	}: OneShotCompositionInput) => ({
		services: await openSessionServices({
			policy: {
				cwd,
				databasePath: path.join(modeWorkspace, "sessions.sqlite"),
				workspace: modeWorkspace,
			},
			sources: {
				createProviderCollection: () => createFakeProviderCollection(recorder),
				...(modeConfigRuntime === undefined
					? {}
					: { configRuntime: () => modeConfigRuntime }),
				...(modePluginRuntime === undefined
					? {}
					: { pluginRuntime: () => modePluginRuntime }),
			},
		}),
	});
	const stdout = captureText();
	const stderr = captureText();
	const context: ApplicationContext = {
		args: ["--plugin", "plugins/jira.ts"],
		configRuntime,
		cwd: workspace,
		invocation: {
			mode: format,
			prompt: "Search Jira for WCO-12.",
		},
		stderr: stderr.writer,
		stdin: (async function* (): AsyncGenerator<Uint8Array> {
			yield* [];
		})(),
		stdinIsTTY: true,
		stdout: stdout.writer,
		pluginRuntime,
	};

	const exitCode =
		format === "json"
			? await runJsonMode(context, { composeServices })
			: await runPrintMode(context, { composeServices });
	return {
		exitCode,
		mappedToolResults,
		stderr: stderr.text,
		stdout: stdout.text,
		steps,
		visibleTools,
	};
};

test("Print Mode calls a selected Plugin Tool and maps its JSON result", async () => {
	const pluginRuntime = await loadPlugins({
		cliPaths: ["plugins/jira.ts"],
		config: configRuntime,
	});
	try {
		const result = await runPluginToolInOneShot("print", pluginRuntime);

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("Found WCO-12.");
		expect(result.stderr).toBe("");
		expect(result.visibleTools[0]).toContain("plugin_jira_search_issues");
		expect(result.mappedToolResults[0]).toContain(
			'"output":{"query":"WCO-12"}'
		);
		expect(result.steps).toBe(2);
	} finally {
		await pluginRuntime.shutdown();
	}
});

test("JSON Mode streams Plugin Tool outcomes as machine-readable events", async () => {
	const pluginRuntime = await loadPlugins({
		cliPaths: ["plugins/jira.ts"],
		config: configRuntime,
	});
	try {
		const result = await runPluginToolInOneShot("json", pluginRuntime);
		const events = result.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const serializedEvents = events
			.map((event) => JSON.stringify(event))
			.join("\n");

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(serializedEvents).toContain("plugin_jira_search_issues");
		expect(serializedEvents).toContain("Found WCO-12.");
		expect(result.visibleTools[0]).toContain("plugin_jira_search_issues");
		expect(result.mappedToolResults[0]).toContain(
			'"output":{"query":"WCO-12"}'
		);
	} finally {
		await pluginRuntime.shutdown();
	}
});

test("file Plugins can request direct names but cannot claim a native tool name", async () => {
	const pluginPathWithCustomName = path.resolve(
		import.meta.dir,
		"../fixtures/namespaced-tool-plugin.ts"
	);
	const runtime = await loadPlugins({
		cliPaths: [path.relative(workspace, pluginPathWithCustomName)],
		config: createConfigRuntime(workspace, configRoot),
	});
	try {
		await runtime.startSession({
			sessionId: "namespace-escape-session",
			workspace,
		});
		expect(
			runtime
				.getToolDescriptors("namespace-escape-session")
				.map(({ name }) => name)
		).toEqual(["jira_search_issues"]);
		expect(runtime.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining("owned by another capability"),
					sourcePath: pluginPathWithCustomName,
				}),
			])
		);
	} finally {
		await runtime.shutdown();
	}
});

test("duplicate model-visible names within one Plugin fail before tools are published", async () => {
	const duplicateNamePath = path.resolve(
		import.meta.dir,
		"../fixtures/duplicate-model-name-plugin.ts"
	);
	const runtime = await loadPlugins({
		cliPaths: [path.relative(workspace, duplicateNamePath)],
		config: configRuntime,
	});
	try {
		await runtime.startSession({
			sessionId: "duplicate-model-name-session",
			workspace,
		});
		expect(runtime.getToolDescriptors("duplicate-model-name-session")).toEqual(
			[]
		);
		expect(runtime.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining(
						"Tool name 'shared_model_name' is already registered by local Tool 'first'"
					),
					sourcePath: duplicateNamePath,
				}),
			])
		);
	} finally {
		await runtime.shutdown();
	}
});

test("a rejected later registration preserves prior tools and reports a diagnostic", async () => {
	const pluginPathWithLateFailure = path.resolve(
		import.meta.dir,
		"../fixtures/late-registration-plugin.ts"
	);
	const runtime = await loadPlugins({
		cliPaths: [path.relative(workspace, pluginPathWithLateFailure)],
		config: createConfigRuntime(workspace, configRoot),
	});
	try {
		expect(
			runtime
				.getToolDescriptors("late-registration-session")
				.map(({ name }) => name)
		).toEqual(["plugin_late_registration_valid_tool"]);
		expect(runtime.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining("Plugin Tool registration failed"),
					sourcePath: pluginPathWithLateFailure,
				}),
			])
		);
	} finally {
		await runtime.shutdown();
	}
});

test("Turn-scoped Plugin registrations override, mask, and preserve outer tools by scope", async () => {
	const scopedPath = path.resolve(
		import.meta.dir,
		"../fixtures/scoped-plugin.ts"
	);
	const runtime = await loadPlugins({
		cliPaths: [path.relative(workspace, scopedPath)],
		config: createConfigRuntime(workspace, configRoot),
	});
	const sessionContext = { sessionId: "scope-session", workspace };
	const turnContext = {
		...sessionContext,
		agentId: agentIdSchema.parse("build"),
		signal: new AbortController().signal,
	};

	try {
		await runtime.startSession(sessionContext);
		const first = await runtime.resolveToolsForTurn(turnContext);
		const firstTool = first[0];
		const second = await runtime.resolveToolsForTurn(turnContext);
		const third = await runtime.resolveToolsForTurn(turnContext);
		const callContext = {
			agentId: agentIdSchema.parse("build"),
			sessionId: sessionContext.sessionId,
			ui: unsupportedPluginUI,
			signal: new AbortController().signal,
			toolCallId: toolCallId("scope-tool-call"),
			registerBackgroundWork: () => undefined,
			workspace,
		};

		expect(
			runtime.diagnostics.filter(({ sourcePath }) => sourcePath === scopedPath)
		).toEqual([]);
		expect(first.map(({ name, description }) => [name, description])).toEqual([
			["plugin_scoped_lookup", "Turn version."],
		]);
		expect(firstTool?.description).toBe("Turn version.");
		expect(second).toEqual([]);
		expect(third[0]?.description).toBe("Session version.");
		expect(firstTool?.handler).toBeDefined();
		expect(await firstTool?.handler({}, callContext)).toMatchObject({
			output: "turn",
			type: "success",
		});
		expect(await third[0]?.handler({}, callContext)).toMatchObject({
			output: "session",
			type: "success",
		});
	} finally {
		await runtime.shutdown();
	}
});

test("a failed pre-Agent-Turn hook omits only that Plugin's tools", async () => {
	const failingPath = path.resolve(
		import.meta.dir,
		"../fixtures/failing-pre-turn-plugin.ts"
	);
	const healthyPath = path.resolve(
		import.meta.dir,
		"../fixtures/healthy-pre-turn-plugin.ts"
	);
	const runtime = await loadPlugins({
		cliPaths: [
			path.relative(workspace, failingPath),
			path.relative(workspace, healthyPath),
		],
		config: createConfigRuntime(workspace, configRoot),
	});
	const session = { sessionId: "isolated-turn-session", workspace };

	try {
		await runtime.startSession(session);
		const tools = await runtime.resolveToolsForTurn({
			...session,
			agentId: agentIdSchema.parse("build"),
			signal: new AbortController().signal,
		});

		expect(tools.map(({ name }) => name)).toEqual([
			"plugin_healthy_pre_turn_lookup",
		]);
		expect(runtime.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining("failed; its tools were omitted"),
					sourcePath: failingPath,
				}),
			])
		);
	} finally {
		await runtime.shutdown();
	}
});

test("Plugins publish status panels and route panel actions through the runtime", async () => {
	let refreshCount = 0;
	let actionReceivedOwnerUI = false;
	const actions: string[] = [];
	const runtime = await loadPlugins({
		bundledPlugins: [
			{
				id: "status_fixture",
				factory: async (api) => {
					const plugin = api.definePlugin({ id: "status_fixture" });
					plugin.registerStatusPanel({
						getSnapshot: () => ({
							items: [
								{
									actions: [
										{ id: "restart", label: "Restart", shortcut: "space" },
									],
									id: "worker",
									label: "Worker",
									status: "warning",
								},
							],
							status: "warning",
							summary: "Needs attention",
						}),
						id: "services",
						indicatorLabel: "Services",
						refresh: async () => {
							refreshCount += 1;
						},
						runAction: async (itemId, actionId, context) => {
							actions.push(`${itemId}:${actionId}`);
							actionReceivedOwnerUI = context?.ui === unsupportedPluginUI;
						},
						subscribe: () => () => undefined,
						title: "Services",
					});
					plugin.registerCommand({
						description: "Open the service status panel.",
						name: "services",
						statusPanelId: "services",
					});
				},
			},
		],
		cliPaths: [],
		config: configRuntime,
	});
	try {
		expect(runtime.getStatusPanels()).toMatchObject([
			{
				id: "services",
				indicatorLabel: "Services",
				pluginId: "status_fixture",
				title: "Services",
			},
		]);
		expect(runtime.getCommands()).toContainEqual(
			expect.objectContaining({
				name: "services",
				pluginId: "status_fixture",
				statusPanelId: "services",
			})
		);
		await runtime.refreshStatusPanel("status_fixture", "services");
		await runtime.runStatusPanelAction(
			"status_fixture",
			"services",
			"worker",
			"restart",
			{
				requestTextInput: async () => undefined,
				ui: unsupportedPluginUI,
			}
		);
		expect({ actions, actionReceivedOwnerUI, refreshCount }).toEqual({
			actions: ["worker:restart"],
			actionReceivedOwnerUI: true,
			refreshCount: 1,
		});
	} finally {
		await runtime.shutdown();
	}
});
