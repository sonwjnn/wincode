import { expect, test } from "bun:test";
import {
	admitPluginUIRequest,
	createPluginUIRequestScope,
} from "../modules/plugins/ui/plugin-ui-request-scope";

test("an abort listener reentering cleanup cannot replace the first Plugin UI result", async () => {
	const scope = createPluginUIRequestScope(() => () => undefined);
	const controller = new AbortController();
	const request = scope.open({
		kind: "input",
		title: "Input",
		defaultValue: "cancelled",
		cleanup: () => controller.abort(),
	});
	controller.signal.addEventListener("abort", () =>
		request.settle({ kind: "resolve", value: "reentrant" })
	);
	request.settle({ kind: "resolve", value: "first" });
	expect(await request.promise).toBe("first");
});

test("cleanup failure rejects the request after releasing its prompt", async () => {
	const events: string[] = [];
	const scope = createPluginUIRequestScope(
		() => () => events.push("prompt ended")
	);
	const error = new Error("cleanup failed");
	const request = scope.open({
		kind: "input",
		title: "Input",
		defaultValue: undefined,
		cleanup: () => {
			events.push("cleanup");
			throw error;
		},
	});
	request.settle({ kind: "cancel" });
	await expect(request.promise).rejects.toBe(error);
	expect(events).toEqual(["cleanup", "prompt ended"]);
});

test("request failure takes precedence over cleanup failure", async () => {
	const scope = createPluginUIRequestScope(() => () => undefined);
	const original = new Error("request failed");
	const request = scope.open({
		kind: "custom",
		title: "Custom",
		defaultValue: undefined,
		cleanup: () => {
			throw new Error("cleanup failed");
		},
	});
	request.settle({ kind: "reject", error: original });
	await expect(request.promise).rejects.toBe(original);
});

test("closing one owner cancels all its requests without cancelling another owner", async () => {
	const owner = createPluginUIRequestScope(() => () => undefined);
	const other = createPluginUIRequestScope(() => () => undefined);
	const open = (scope: typeof owner) =>
		scope.open({
			kind: "input",
			title: "Input",
			defaultValue: "cancelled",
			cleanup: () => undefined,
		});
	const first = open(owner);
	const second = open(owner);
	const unrelated = open(other);
	owner.close();
	expect(await first.promise).toBe("cancelled");
	expect(await second.promise).toBe("cancelled");
	expect(unrelated.isPending()).toBe(true);
	unrelated.settle({ kind: "resolve", value: "response" });
	expect(await unrelated.promise).toBe("response");
});

test("closed owners cannot start another prompt from cancellation cleanup", async () => {
	let starts = 0;
	const scope = createPluginUIRequestScope(() => {
		starts += 1;
		return () => undefined;
	});
	let nested: Promise<string> | undefined;
	const request = scope.open({
		kind: "input",
		title: "Input",
		defaultValue: "cancelled",
		cleanup: () => {
			nested = scope.open({
				kind: "input",
				title: "Late",
				defaultValue: "closed",
				cleanup: () => undefined,
			}).promise;
		},
	});
	scope.close();
	expect(await request.promise).toBe("cancelled");
	expect(await nested).toBe("closed");
	expect(starts).toBe(1);
});

test("a dialog nobody can answer settles to its default instead of opening", () => {
	const aborted = { signal: AbortSignal.abort() };
	expect(admitPluginUIRequest(true, undefined).kind).toBe("default");
	expect(admitPluginUIRequest(false, aborted).kind).toBe("default");
	expect(admitPluginUIRequest(false, { timeout: 0 }).kind).toBe("default");
	// A Plugin shutting down must not fail on options nobody will use.
	expect(admitPluginUIRequest(true, { timeout: -1 }).kind).toBe("default");
	expect(admitPluginUIRequest(false, { ...aborted, timeout: -1 }).kind).toBe(
		"default"
	);
});

test("an invalid dialog timeout is reported to the Plugin as a RangeError", () => {
	for (const timeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
		expect(admitPluginUIRequest(false, { timeout })).toEqual({
			error: new RangeError(
				"Plugin UI timeout must be a finite non-negative number."
			),
			kind: "reject",
		});
	}
});

test("a dialog with no timeout or a positive one opens", () => {
	expect(admitPluginUIRequest(false, undefined).kind).toBe("open");
	expect(admitPluginUIRequest(false, { timeout: 1 }).kind).toBe("open");
});
