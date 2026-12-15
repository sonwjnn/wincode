import { describe, expect, test } from "bun:test";
import { omitUndefined } from "@wincode/utils";
import { z } from "zod";
import {
	createPluginRegistrations,
	PluginRegistrationError,
	type PluginRegistrationsInput,
} from "@/modules/plugins/registration-scopes";
import type { PluginToolDescriptor } from "@/modules/plugins/types";

const SESSION = "session";
const alpha = { id: "alpha", sourcePath: "/plugins/alpha.ts" };
const beta = { id: "beta", sourcePath: "/plugins/beta.ts" };

const tool = (name: string, modelName?: string, description = name) => ({
	description,
	handler: () => ({ output: name, type: "success" as const }),
	inputSchema: z.object({}),
	...omitUndefined({ modelName }),
	name,
});

const command = (name: string, description = name) => ({
	description,
	handler: () => name,
	name,
});

const setup = (input: Omit<PluginRegistrationsInput, "report"> = {}) => {
	const reports: { message: string; severity: string; sourcePath: string }[] =
		[];
	const registrations = createPluginRegistrations({
		...input,
		report: ({ sourcePath }, message, severity) =>
			reports.push({ message, severity, sourcePath }),
	});
	return { registrations, reports };
};

const descriptions = (tools: readonly PluginToolDescriptor[]): string[] =>
	tools.map(({ description }) => description);

describe("scope precedence", () => {
	test("a narrower scope overrides a tool without changing it for wider scopes", () => {
		const { registrations } = setup();
		const factory = registrations.openFactory(alpha);
		factory.api.registerTool(tool("lookup", undefined, "factory"));
		factory.publish();
		const session = registrations.openSession(alpha, SESSION);
		session.api.registerTool(tool("lookup", undefined, "session"));
		session.publish();
		const turn = registrations.beginTurn(SESSION);
		const turnScope = turn.open(alpha);
		turnScope.api.registerTool(tool("lookup", undefined, "turn"));
		turnScope.publish();

		expect(descriptions(turn.tools("alpha"))).toEqual(["turn"]);
		expect(descriptions(registrations.tools("alpha", SESSION))).toEqual([
			"session",
		]);
		expect(descriptions(registrations.tools("alpha", "other"))).toEqual([
			"factory",
		]);
	});

	test("a Tool Mask hides the tool only in its own scope and only for its own Plugin", () => {
		const { registrations } = setup();
		for (const owner of [alpha, beta]) {
			const factory = registrations.openFactory(owner);
			factory.api.registerTool(tool("search"));
			factory.publish();
		}
		const turn = registrations.beginTurn(SESSION);
		const scope = turn.open(alpha);
		scope.api.unregisterTool("search");
		scope.publish();

		expect(turn.tools("alpha")).toEqual([]);
		expect(descriptions(turn.tools("beta"))).toEqual(["search"]);
		expect(descriptions(registrations.tools("alpha", SESSION))).toEqual([
			"search",
		]);
	});

	test("registering again after unregistering in one scope makes the new tool available", () => {
		const { registrations } = setup();
		const factory = registrations.openFactory(alpha);
		factory.api.registerTool(tool("lookup", undefined, "old"));
		factory.publish();
		const session = registrations.openSession(alpha, SESSION);
		session.api.unregisterTool("lookup");
		session.api.registerTool(tool("lookup", undefined, "new"));
		session.publish();

		expect(descriptions(registrations.tools("alpha", SESSION))).toEqual([
			"new",
		]);
	});

	test("a tool registered and then unregistered in one scope is not offered", () => {
		const { registrations } = setup();
		const session = registrations.openSession(alpha, SESSION);
		session.api.registerTool(tool("lookup"));
		session.api.unregisterTool("lookup");
		session.publish();

		expect(registrations.tools("alpha", SESSION)).toEqual([]);
	});

	test("a Session command replaces the same Plugin's factory command only in that Session", () => {
		const { registrations } = setup();
		const factory = registrations.openFactory(alpha);
		factory.api.registerCommand(command("go", "factory"));
		factory.publish();
		const session = registrations.openSession(alpha, SESSION);
		session.api.registerCommand(command("go", "session"));
		session.publish();
		const current = (sessionId?: string) =>
			registrations
				.commands("alpha", sessionId)
				.map(({ description }) => description);

		expect(current(SESSION)).toEqual(["session"]);
		expect(current()).toEqual(["factory"]);
		registrations.closeSession(SESSION);
		expect(current(SESSION)).toEqual(["factory"]);
	});
});

describe("scope lifetime", () => {
	test("registrations stay invisible until publish, and discard leaves nothing behind", () => {
		const { registrations } = setup();
		const discarded = registrations.openSession(alpha, SESSION);
		discarded.api.registerTool(tool("lookup", "shared"));
		discarded.api.registerCommand(command("go"));
		expect(registrations.tools("alpha", SESSION)).toEqual([]);
		discarded.discard();
		discarded.publish();

		expect(registrations.tools("alpha", SESSION)).toEqual([]);
		expect(registrations.commands("alpha", SESSION)).toEqual([]);
		// The discarded names must be free for another Plugin.
		const other = registrations.openSession(beta, SESSION);
		other.api.registerTool(tool("lookup", "shared"));
		other.api.registerCommand(command("go"));
		other.publish();
		expect(registrations.tools("beta", SESSION)).toHaveLength(1);
	});

	test("a call after the scope closes throws instead of being silently ignored", () => {
		const { registrations } = setup();
		const session = registrations.openSession(alpha, SESSION);
		session.publish();
		const turnScope = registrations.beginTurn(SESSION).open(alpha);
		turnScope.discard();

		for (const late of [
			() => session.api.registerTool(tool("late")),
			() => session.api.unregisterTool("late"),
			() => session.api.registerCommand(command("late")),
			() => turnScope.api.registerTool(tool("late")),
		]) {
			expect(late).toThrow("Plugin registration is closed.");
		}
	});
});

describe("name ownership", () => {
	test("another Plugin cannot take a name its owner masked for the Session or the Turn", () => {
		const { registrations, reports } = setup();
		const factory = registrations.openFactory(alpha);
		factory.api.registerTool(tool("mine", "shared"));
		factory.publish();
		const mask = registrations.openSession(alpha, SESSION);
		mask.api.unregisterTool("mine");
		mask.publish();
		const session = registrations.openSession(beta, SESSION);
		const turnScope = registrations.beginTurn(SESSION).open(beta);

		for (const { api } of [session, turnScope]) {
			expect(() => api.registerTool(tool("theirs", "shared"))).toThrow(
				PluginRegistrationError
			);
		}
		expect(reports).toHaveLength(2);
		expect(reports[0]).toMatchObject({
			message: expect.stringContaining("'shared' is owned by another"),
			severity: "error",
			sourcePath: beta.sourcePath,
		});
	});

	test("a name registered for one Turn is held against later Plugins in that Turn only", () => {
		const { registrations } = setup();
		const turn = registrations.beginTurn(SESSION);
		const first = turn.open(alpha);
		first.api.registerTool(tool("one", "shared"));
		first.publish();

		expect(() =>
			turn.open(beta).api.registerTool(tool("two", "shared"))
		).toThrow("owned by another capability");
		const next = registrations.beginTurn(SESSION).open(beta);
		expect(() => next.api.registerTool(tool("two", "shared"))).not.toThrow();
	});

	test("a disabled Plugin contributes nothing and releases its tool and command names", () => {
		const disabled = new Set<string>();
		const { registrations } = setup({ isEnabled: (id) => !disabled.has(id) });
		const factory = registrations.openFactory(alpha);
		factory.api.registerTool(tool("mine", "shared"));
		factory.api.registerCommand(command("go"));
		factory.publish();
		disabled.add("alpha");
		const session = registrations.openSession(beta, SESSION);
		session.api.registerTool(tool("theirs", "shared"));
		session.api.registerCommand(command("go"));
		session.publish();

		expect(registrations.tools("alpha", SESSION)).toEqual([]);
		expect(registrations.commands("alpha", SESSION)).toEqual([]);
		expect(registrations.tools("beta", SESSION)).toHaveLength(1);
		expect(registrations.commands("beta", SESSION)).toHaveLength(1);
	});

	test("a second visible tool with the same public name is refused and the first is kept", () => {
		const { registrations } = setup();
		for (const scope of [
			registrations.openFactory(alpha),
			registrations.openSession(alpha, SESSION),
		]) {
			scope.api.registerTool(tool("one", "shared"));
			expect(() => scope.api.registerTool(tool("two", "shared"))).toThrow(
				"already registered by local Tool 'one'"
			);
			scope.api.registerTool(tool("three"));
			scope.publish();
		}

		expect(descriptions(registrations.tools("alpha"))).toEqual([
			"one",
			"three",
		]);
		expect(descriptions(registrations.tools("alpha", SESSION))).toEqual([
			"one",
			"three",
		]);
	});

	test("a Plugin may reuse its own public name once the earlier tool is masked", () => {
		const { registrations } = setup();
		const factory = registrations.openFactory(alpha);
		factory.api.registerTool(tool("one", "shared"));
		factory.publish();
		const session = registrations.openSession(alpha, SESSION);
		session.api.unregisterTool("one");
		session.api.registerTool(tool("two", "shared"));
		session.publish();

		expect(
			registrations
				.tools("alpha", SESSION)
				.map(({ localName, name }) => ({ localName, name }))
		).toEqual([{ localName: "two", name: "shared" }]);
		// Restoring the first tool would make the public name ambiguous.
		expect(() =>
			registrations
				.beginTurn(SESSION)
				.open(alpha)
				.api.registerTool(tool("one", "shared"))
		).toThrow("already registered by local Tool 'two'");
	});

	test("host tool names cannot be claimed", () => {
		const { registrations } = setup({ reservedToolNames: ["bash"] });
		expect(() =>
			registrations.openFactory(alpha).api.registerTool(tool("run", "bash"))
		).toThrow("owned by another capability");
	});

	test("commands colliding with a host or another Plugin's command are refused regardless of case", () => {
		const { registrations } = setup({ reservedCommandNames: ["Settings"] });
		const factory = registrations.openFactory(alpha);
		factory.api.registerCommand(command("go"));
		factory.publish();
		const session = registrations.openSession(beta, SESSION);

		expect(() => session.api.registerCommand(command("settings"))).toThrow(
			"collides with an active command"
		);
		expect(() => session.api.registerCommand(command("go"))).toThrow(
			"owned by Plugin 'alpha'"
		);
	});

	test("a command colliding with a Custom Command is skipped with a warning in every scope", () => {
		const { registrations, reports } = setup({
			customCommandNames: ["deploy"],
			reservedCommandNames: ["deploy"],
		});
		const scopes = [
			registrations.openFactory(alpha),
			registrations.openSession(alpha, SESSION),
		];
		for (const { api, publish } of scopes) {
			api.registerCommand(command("deploy"));
			api.registerCommand(command("after"));
			publish();
		}

		expect(
			registrations.commands("alpha", SESSION).map(({ name }) => name)
		).toEqual(["after"]);
		expect(reports.map(({ severity }) => severity)).toEqual([
			"warning",
			"warning",
		]);
	});
});
