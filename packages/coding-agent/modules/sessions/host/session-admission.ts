import type { SessionId } from "@/shared/identifiers";

/**
 * What may be running. `exclusive` covers delete, export, fork, Context edits
 * and history navigation, which follow the same rules.
 */
export type SessionOperation = "exclusive" | "opening" | "reload" | "work";

export type SessionAdmissionBlocker = SessionOperation | "shutdown";

export type SessionAdmissionResult =
	| Readonly<{ kind: "admitted"; release: () => void }>
	| Readonly<{ blockedBy: SessionAdmissionBlocker; kind: "refused" }>;

/**
 * Decides which operations may run together, without knowing about Hosts. An
 * admitted operation holds its place until it calls `release`.
 */
export type SessionAdmission = Readonly<{
	/** Only `reload` and work outside any Session leave out the Session ID. */
	acquire: (
		operation: SessionOperation,
		sessionId?: SessionId
	) => SessionAdmissionResult;
	/** Returns what stops an idle Host of this Session from unloading now. */
	blocksUnload: (sessionId: SessionId) => SessionAdmissionBlocker | undefined;
	/** Refuses everything new, then waits for exclusive operations to finish. */
	close: () => Promise<void>;
	isReloading: () => boolean;
}>;

type Hold = Readonly<{
	completed: Promise<void>;
	operation: SessionOperation;
	sessionId: SessionId | undefined;
}>;

/** Each row lists what the operation cannot run beside. The first match is reported. */
const CONFLICTS: Readonly<
	Record<SessionOperation | "unload", readonly SessionOperation[]>
> = {
	exclusive: ["reload", "exclusive", "opening", "work"],
	opening: ["reload", "exclusive"],
	reload: ["reload", "exclusive", "opening", "work"],
	// An open request survives an unload: it waits, then creates a new Host.
	unload: ["reload", "exclusive", "work"],
	work: ["reload", "exclusive"],
};

export const createSessionAdmission = (): SessionAdmission => {
	const holds = new Set<Hold>();
	let closed = false;

	const findBlocker = (
		operation: keyof typeof CONFLICTS,
		sessionId: SessionId | undefined
	): SessionAdmissionBlocker | undefined => {
		if (closed) {
			return "shutdown";
		}
		return CONFLICTS[operation].find((candidate) =>
			[...holds].some(
				(hold) =>
					hold.operation === candidate &&
					// A reload affects every Session; anything else only its own.
					(operation === "reload" ||
						candidate === "reload" ||
						(sessionId !== undefined && hold.sessionId === sessionId))
			)
		);
	};

	return Object.freeze({
		acquire(operation, sessionId) {
			const blockedBy = findBlocker(operation, sessionId);
			if (blockedBy !== undefined) {
				return Object.freeze({ blockedBy, kind: "refused" });
			}
			const completed = Promise.withResolvers<void>();
			const hold: Hold = {
				completed: completed.promise,
				operation,
				sessionId,
			};
			holds.add(hold);
			return Object.freeze({
				kind: "admitted",
				release: () => {
					holds.delete(hold);
					completed.resolve();
				},
			});
		},
		blocksUnload: (sessionId) => findBlocker("unload", sessionId),
		async close() {
			closed = true;
			// A reload is not awaited: it may shut the manager down itself.
			await Promise.all(
				[...holds]
					.filter(({ operation }) => operation === "exclusive")
					.map(({ completed }) => completed)
			);
		},
		isReloading: () =>
			[...holds].some(({ operation }) => operation === "reload"),
	});
};
