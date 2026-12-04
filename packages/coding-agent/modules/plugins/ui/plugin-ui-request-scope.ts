import type { PluginUIPromptKind } from "../public";

export type PluginUIRequestOutcome<Value> =
	| Readonly<{ kind: "resolve"; value: Value }>
	| Readonly<{ kind: "cancel" | "dismiss" }>
	| Readonly<{ kind: "reject"; error: unknown }>;

export type PluginUIRequest<Value> = Readonly<{
	promise: Promise<Value>;
	isPending: () => boolean;
	settle: (outcome: PluginUIRequestOutcome<Value>) => void;
}>;

type RequestOptions<Value> = Readonly<{
	kind: PluginUIPromptKind;
	title: string;
	defaultValue: Value;
	cleanup: (outcome: PluginUIRequestOutcome<Value>) => void;
}>;

export type PluginUIRequestScope = Readonly<{
	open: <Value>(options: RequestOptions<Value>) => PluginUIRequest<Value>;
	close: () => void;
}>;

const releasePluginUIRequest = (
	cleanup: () => void,
	endPrompt: () => void
): Readonly<{ error: unknown }> | undefined => {
	let failure: Readonly<{ error: unknown }> | undefined;
	for (const release of [cleanup, endPrompt]) {
		try {
			release();
		} catch (error) {
			failure ??= { error };
		}
	}
	return failure;
};

/** Owns request settlement; presentation cleanup remains with the host. */
export const createPluginUIRequestScope = (
	beginPrompt: (kind: PluginUIPromptKind, title: string) => () => void
): PluginUIRequestScope => {
	const active = new Set<() => void>();
	let closed = false;
	return Object.freeze({
		open<Value>(options: RequestOptions<Value>): PluginUIRequest<Value> {
			const result = Promise.withResolvers<Value>();
			let pending = !closed;
			let endPrompt = (): void => undefined;
			const settle = (outcome: PluginUIRequestOutcome<Value>): void => {
				if (!pending) {
					return;
				}
				pending = false;
				active.delete(cancel);
				const failure = releasePluginUIRequest(
					() => options.cleanup(outcome),
					endPrompt
				);
				if (outcome.kind === "reject") {
					result.reject(outcome.error);
				} else if (failure === undefined) {
					result.resolve(
						outcome.kind === "resolve" ? outcome.value : options.defaultValue
					);
				} else {
					result.reject(failure.error);
				}
			};
			const cancel = (): void => settle({ kind: "cancel" });
			const request = Object.freeze({
				promise: result.promise,
				isPending: () => pending,
				settle,
			});
			if (closed) {
				result.resolve(options.defaultValue);
				return request;
			}
			active.add(cancel);
			try {
				const release = beginPrompt(options.kind, options.title);
				if (pending) {
					endPrompt = release;
				} else {
					release();
				}
			} catch (error) {
				settle({ kind: "reject", error });
			}
			return request;
		},
		close() {
			if (closed) {
				return;
			}
			closed = true;
			for (const cancel of [...active]) {
				cancel();
			}
		},
	});
};
