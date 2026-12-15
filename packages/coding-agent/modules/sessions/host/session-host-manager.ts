import { getErrorMessage } from "@wincode/utils";
import type {
	PluginSessionContext,
	PluginSessionHistoryNavigationInputContext,
} from "@/modules/plugins/public";
import type { PluginRuntime } from "@/modules/plugins/runtime";
import { resolveProviderModelSelectionForHost } from "@/modules/providers/provider-model-selection";
import type { SessionHistoryPath } from "@/modules/sessions/session-pagination-types";
import type { PluginSessionHistoryPersistence } from "@/modules/sessions/session-plugin-history";
import type { PluginSessionStatePersistence } from "@/modules/sessions/session-plugin-state";
import type { SessionWriteOutcome } from "@/modules/sessions/session-write-outcome";
import { SessionWriteOutcomeError } from "@/modules/sessions/session-write-outcome";
import type { SessionId } from "@/shared/identifiers";
import type { SessionHistoryNavigationOutcome } from "../sdk-contract";
import { nextChatSelection, restoreSelection } from "../selection";
import type { PluginSessionState } from "../storage/plugin-session-state";
import type { SessionCatalog } from "../storage/session-catalog";
import type { SessionHistory } from "../storage/session-history";
import type { SessionLifecycle } from "../storage/session-lifecycle";
import { projectSessionMessageRecords } from "../transcript-projection";
import { assertImportedSessionAgentIsAvailable } from "./imported-session-agent";
import {
	createSessionAdmission,
	type SessionOperation,
} from "./session-admission";
import { createSessionHost } from "./session-host";
import {
	type SessionHostAction,
	SessionHostBusyError,
	type SessionHostBusyReason,
} from "./session-host-busy-error";
import type {
	HostManagerSelectionCapabilities,
	PreparedSessionProviderComposition,
	SessionCapabilities,
	SessionHost,
	SessionHostManager,
	SessionHostManagerEvent,
	SessionHostOptions,
} from "./types";

type ManagedHostEntry = {
	capabilities: SessionCapabilities;
	closing: Promise<void> | undefined;
	executionMode: SessionHostOptions["executionMode"];
	host: SessionHost | undefined;
	opening: Promise<SessionHost>;
	openingComplete: boolean;
	sessionId: SessionId;
	unsubscribeEvents: (() => void) | undefined;
	unsubscribeSnapshot: (() => void) | undefined;
	unsubscribeBackgroundWork: (() => void) | undefined;
	views: number;
	historyGeneration: number;
	pluginRuntime?: PluginRuntime;
	pluginSessionContext: PluginSessionContext;
	pluginSessionStatePersistence: PluginSessionStatePersistence;
	pluginSessionHistoryPersistence: PluginSessionHistoryPersistence;
	pendingPluginSessionStorageError: Error | undefined;
	sessionHistory: SessionHistory;
	unloadCheck: Promise<void> | undefined;
	/** Set when the last view left while Session work was still being accepted. */
	unloadAfterWork: boolean;
};

type ExclusiveAction = Exclude<SessionHostAction, "open" | "reload" | "work">;

const operationFor = (action: SessionHostAction): SessionOperation => {
	switch (action) {
		case "open":
			return "opening";
		case "reload":
		case "work":
			return action;
		default:
			return "exclusive";
	}
};

type HostIdleRule = Readonly<{
	/** Steering Messages still waiting to be processed do not count as work. */
	allowsPendingSteering: boolean;
	/** Storage that is blocked by a failed write does not count as busy. */
	allowsBlockedStorage: boolean;
}>;

/**
 * How idle an open Host must be. Closing or copying out a Session is the way
 * to leave blocked storage behind, while the others build on what it holds.
 */
const HOST_IDLE_RULES: Readonly<
	Record<ExclusiveAction | "reload" | "unload", HostIdleRule>
> = {
	"context-edit": { allowsBlockedStorage: false, allowsPendingSteering: false },
	delete: { allowsBlockedStorage: true, allowsPendingSteering: false },
	export: { allowsBlockedStorage: true, allowsPendingSteering: false },
	fork: { allowsBlockedStorage: false, allowsPendingSteering: true },
	navigation: { allowsBlockedStorage: false, allowsPendingSteering: false },
	reload: { allowsBlockedStorage: false, allowsPendingSteering: false },
	unload: { allowsBlockedStorage: true, allowsPendingSteering: false },
};

const hostWorkReason = (
	entry: ManagedHostEntry,
	host: SessionHost,
	{ allowsBlockedStorage, allowsPendingSteering }: HostIdleRule
): SessionHostBusyReason | undefined => {
	const snapshot = host.getSnapshot();
	if (snapshot.projectionBlocked && !allowsBlockedStorage) {
		return "storage";
	}
	if (
		entry.pluginRuntime?.hasBackgroundWork(entry.sessionId) === true ||
		snapshot.turnActive ||
		snapshot.isCompacting ||
		snapshot.executions.length > 0 ||
		snapshot.queuedSubmissions.length > 0 ||
		snapshot.steeringMessages.some(({ status }) => status === "processing")
	) {
		return "active";
	}
	if (snapshot.projectionBlocked) {
		return;
	}
	if (snapshot.error !== null) {
		return "error";
	}
	return snapshot.steeringMessages.length > 0 && !allowsPendingSteering
		? "active"
		: undefined;
};

const assertHostIdle = (
	entry: ManagedHostEntry,
	action: ExclusiveAction | "reload"
): void => {
	const { host } = entry;
	let reason: SessionHostBusyReason | undefined;
	if (!entry.openingComplete || host === undefined) {
		reason = "opening";
	} else if (entry.closing !== undefined || entry.unloadCheck !== undefined) {
		reason = "closing";
	} else {
		reason = hostWorkReason(entry, host, HOST_IDLE_RULES[action]);
	}
	if (reason !== undefined) {
		throw new SessionHostBusyError(action, reason, entry.sessionId);
	}
};

let interactiveManager: SessionHostManager | undefined;

const runBeforeHistoryNavigationHook = async (
	entry: ManagedHostEntry,
	context: PluginSessionHistoryNavigationInputContext
): Promise<SessionHistoryNavigationOutcome | null> => {
	const hook = entry.pluginRuntime?.runBeforeSessionHistoryNavigation;
	if (hook === undefined) {
		return null;
	}
	try {
		const reason = await hook(context);
		return reason === undefined
			? null
			: {
					kind: "rejected",
					code: "plugin_navigation_rejected",
					reason,
				};
	} catch (error) {
		return {
			kind: "rejected",
			code: "plugin_navigation_rejected",
			reason: getErrorMessage(
				error,
				"A Plugin could not prepare for history navigation."
			),
		};
	}
};

const completeHistoryNavigation = async (
	entry: ManagedHostEntry,
	host: SessionHost,
	history: SessionHistory,
	previousPath: SessionHistoryPath,
	operationId: string,
	outcome: SessionHistoryNavigationOutcome
): Promise<SessionHistoryNavigationOutcome> => {
	if (outcome.kind !== "navigated") {
		return outcome;
	}
	try {
		const pathAfterNavigation = await history.readSessionHistoryPath(
			entry.sessionId
		);
		entry.historyGeneration = pathAfterNavigation.historyGeneration;
		const afterContext: PluginSessionHistoryNavigationInputContext = {
			...entry.pluginSessionContext,
			fromEntryId: previousPath.activeLeafId,
			historyGeneration: pathAfterNavigation.historyGeneration,
			operationId,
			toEntryId: pathAfterNavigation.activeLeafId,
		};
		await entry.pluginRuntime?.notifySessionHistoryNavigated?.(afterContext);
		const completedPath = await history.readSessionHistoryPath(entry.sessionId);
		return { ...outcome, activeLeafId: completedPath.activeLeafId };
	} catch (error) {
		const navigationError =
			error instanceof Error
				? error
				: new Error("A Plugin could not restore Session history state.");
		host.blockExecution(navigationError);
		let activeLeafId = outcome.activeLeafId;
		try {
			activeLeafId = (await history.readSessionHistoryPath(entry.sessionId))
				.activeLeafId;
		} catch {
			// The committed navigation result remains the best-known durable leaf.
		}
		return {
			kind: "committed-blocked",
			activeLeafId,
			reason: navigationError.message,
			writeOutcome: outcome.writeOutcome,
		};
	}
};

export const createSessionHostManager = (
	processPluginRuntime?: PluginRuntime
): SessionHostManager => {
	const entries = new Map<SessionId, ManagedHostEntry>();
	const admission = createSessionAdmission();
	let currentPluginRuntime = processPluginRuntime;
	const eventListeners = new Set<(event: SessionHostManagerEvent) => void>();
	let shutdownPromise: Promise<void> | undefined;
	const emit = (event: SessionHostManagerEvent): void => {
		for (const listener of [...eventListeners]) {
			try {
				listener(event);
			} catch {
				// One consumer cannot interrupt another session's runtime.
			}
		}
	};
	const canUnload = (entry: ManagedHostEntry, host: SessionHost): boolean =>
		hostWorkReason(entry, host, HOST_IDLE_RULES.unload) === undefined;
	const maybeUnload = async (entry: ManagedHostEntry): Promise<void> => {
		if (!entry.openingComplete) {
			return;
		}
		const blockedBy = admission.blocksUnload(entry.sessionId);
		if (blockedBy !== undefined) {
			// Closing during work would reject a message the user already sent.
			entry.unloadAfterWork ||= blockedBy === "work" && entry.views === 0;
			return;
		}
		if (entry.unloadCheck !== undefined) {
			await entry.unloadCheck;
			return;
		}
		const host = entry.host;
		if (
			entry.views > 0 ||
			host === undefined ||
			entry.closing !== undefined ||
			!canUnload(entry, host)
		) {
			return;
		}
		const unloadCheck = Promise.withResolvers<void>();
		entry.unloadCheck = unloadCheck.promise;
		try {
			const closing = host.shutdown();
			entry.closing = closing;
			try {
				await closing;
			} finally {
				await entry.pluginRuntime?.stopSession(entry.pluginSessionContext);
				entry.unsubscribeEvents?.();
				entry.unsubscribeSnapshot?.();
				entry.unsubscribeBackgroundWork?.();
				if (entries.get(entry.sessionId) === entry) {
					entries.delete(entry.sessionId);
				}
			}
		} finally {
			if (entry.unloadCheck === unloadCheck.promise) {
				entry.unloadCheck = undefined;
			}
			unloadCheck.resolve();
		}
	};
	const createEntry = (
		capabilities: SessionCapabilities,
		sessionId: SessionId,
		executionMode: SessionHostOptions["executionMode"],
		providerModel: SessionHostOptions["providerModel"],
		providerCollection: SessionHostOptions["providerCollection"],
		autoContinue: boolean,
		historyGeneration: number,
		sessionHistory: SessionHistory,
		pluginSessionState: PluginSessionState,
		createHost: (
			options: Omit<SessionHostOptions, "storage">
		) => Promise<SessionHost>
	): ManagedHostEntry => {
		const opened = Promise.withResolvers<SessionHost>();
		const sessionSdk = capabilities.getSessionSdk?.();
		const reportPluginWriteOutcome = (
			outcome: SessionWriteOutcome
		): Error | undefined => {
			if (
				outcome.kind !== "indeterminate" &&
				!(outcome.kind === "committed" && outcome.projection === "blocked")
			) {
				return;
			}
			const error = new SessionWriteOutcomeError(outcome);
			const activeEntry = entries.get(sessionId);
			if (activeEntry?.host === undefined) {
				if (activeEntry !== undefined) {
					activeEntry.pendingPluginSessionStorageError ??= error;
				}
			} else {
				activeEntry.host.reportStorageError(error);
			}
			return error;
		};
		const entry: ManagedHostEntry = {
			capabilities,
			closing: undefined,
			sessionHistory,
			executionMode,
			host: undefined,
			opening: opened.promise,
			openingComplete: false,
			sessionId,
			unsubscribeEvents: undefined,
			unsubscribeSnapshot: undefined,
			views: 0,
			historyGeneration,
			unsubscribeBackgroundWork: undefined,
			pluginRuntime: capabilities.getPluginRuntime?.() ?? currentPluginRuntime,
			pluginSessionContext: {
				...(executionMode === undefined ? {} : { executionMode }),
				sessionId,
				...(sessionSdk === undefined ? {} : { sessionSdk }),
				workspace: capabilities.getConfig().workspace,
			},
			pendingPluginSessionStorageError: undefined,
			pluginSessionStatePersistence: {
				getHistoryGeneration: () => entry.historyGeneration,
				read: (pluginId, key) =>
					pluginSessionState.getPluginSessionState(sessionId, pluginId, key),
				mutate: (pluginId, mutation) =>
					pluginSessionState.mutatePluginSessionState(
						sessionId,
						pluginId,
						mutation
					),
				reportWriteOutcome: reportPluginWriteOutcome,
			},
			pluginSessionHistoryPersistence: {
				append: (pluginId, input) =>
					sessionHistory.appendPluginSessionHistoryEntry(
						sessionId,
						pluginId,
						input
					),
				read: (pluginId, options) =>
					sessionHistory.readPluginSessionHistoryPage(
						sessionId,
						pluginId,
						options
					),
				reportWriteOutcome: reportPluginWriteOutcome,
			},
			unloadCheck: undefined,
			unloadAfterWork: false,
		};
		entries.set(sessionId, entry);
		entry.unsubscribeBackgroundWork =
			entry.pluginRuntime?.onBackgroundWorkChange(sessionId, () => {
				void maybeUnload(entry);
			});
		const sessionStart =
			entry.pluginRuntime
				?.startSession(
					entry.pluginSessionContext,
					entry.pluginSessionStatePersistence,
					entry.pluginSessionHistoryPersistence
				)
				.catch(() => undefined) ?? Promise.resolve();
		void sessionStart
			.then(() =>
				createHost({
					autoContinue:
						autoContinue &&
						entry.pendingPluginSessionStorageError === undefined,
					capabilities,
					...(executionMode === undefined ? {} : { executionMode }),
					...(providerModel === undefined ? {} : { providerModel }),
					...(providerCollection === undefined ? {} : { providerCollection }),
					sessionId,
				})
			)
			.then(
				(host) => {
					entry.host = host;
					if (entry.pendingPluginSessionStorageError !== undefined) {
						host.reportStorageError(entry.pendingPluginSessionStorageError);
						entry.pendingPluginSessionStorageError = undefined;
					}
					entry.unsubscribeEvents = host.onEvent((event) =>
						emit({ event, sessionId, type: "session-event" })
					);
					entry.unsubscribeSnapshot = host.subscribe(() => {
						void maybeUnload(entry);
					});
					entry.openingComplete = true;
					opened.resolve(host);
				},
				(error: unknown) => {
					if (entries.get(sessionId) === entry) {
						entries.delete(sessionId);
					}
					opened.reject(error);
				}
			);
		return entry;
	};
	const waitForEntryTransition = async (
		entry: ManagedHostEntry | undefined
	): Promise<boolean> => {
		if (entry?.unloadCheck !== undefined) {
			await entry.unloadCheck;
			return true;
		}
		if (entry?.closing !== undefined) {
			await entry.closing.catch(() => undefined);
			return true;
		}
		return false;
	};
	const releaseViewReference = (
		entry: ManagedHostEntry,
		view: boolean
	): void => {
		if (view) {
			entry.views = Math.max(0, entry.views - 1);
		}
	};
	const awaitEntryOpening = async (
		entry: ManagedHostEntry,
		view: boolean
	): Promise<void> => {
		try {
			await entry.opening;
		} catch (error) {
			releaseViewReference(entry, view);
			throw error;
		}
	};
	const createOpenEntry = async (
		capabilities: SessionCapabilities,
		sessionHistory: SessionHistory,
		pluginSessionState: PluginSessionState,
		createHost: (
			options: Omit<SessionHostOptions, "storage">
		) => Promise<SessionHost>,
		sessionId: SessionId,
		executionMode: SessionHostOptions["executionMode"],
		providerModel: SessionHostOptions["providerModel"],
		providerCollection: SessionHostOptions["providerCollection"],
		view: boolean,
		autoContinue: boolean
	): Promise<ManagedHostEntry> => {
		const historyPath = await sessionHistory.readSessionHistoryPath(sessionId);
		const entry = createEntry(
			capabilities,
			sessionId,
			executionMode,
			providerModel,
			providerCollection,
			autoContinue,
			historyPath.historyGeneration,
			sessionHistory,
			pluginSessionState,
			createHost
		);
		if (view) {
			entry.views += 1;
		}
		await awaitEntryOpening(entry, view);
		return entry;
	};
	const continuePendingSteering = async (
		entry: ManagedHostEntry
	): Promise<void> => {
		const host = entry.host;
		if (
			host !== undefined &&
			!host.isImportedSessionActivationPending() &&
			host.getSnapshot().steeringMessages[0]?.status === "pending"
		) {
			await host.agentSession.continue();
		}
	};
	const reuseOpenEntry = async (
		entry: ManagedHostEntry,
		view: boolean,
		autoContinue: boolean
	): Promise<ManagedHostEntry | undefined> => {
		if (await waitForEntryTransition(entry)) {
			return;
		}
		if (view) {
			entry.views += 1;
		}
		await awaitEntryOpening(entry, view);
		if (entry.closing !== undefined) {
			releaseViewReference(entry, view);
			await entry.closing.catch(() => undefined);
			return;
		}
		if (autoContinue) {
			await continuePendingSteering(entry);
		}
		return entry;
	};
	const assertProviderModelSelectionBeforeHost = async (
		capabilities: HostManagerSelectionCapabilities,
		sessionCatalog: SessionCatalog,
		sessionHistory: SessionHistory,
		sessionLifecycle: SessionLifecycle,
		sessionId: SessionId,
		providerModel: SessionHostOptions["providerModel"],
		agentPinSelection: SessionHostOptions["providerModel"]
	): Promise<void> => {
		const [session, historyPath] = await Promise.all([
			sessionCatalog.getSession(sessionId),
			sessionHistory.readSessionHistoryPath(sessionId),
		]);
		const selectedPathRecords = historyPath.records;
		const messages = selectedPathRecords.flatMap((record) =>
			projectSessionMessageRecords(record.messages, record)
		);
		// The Session's recorded tiers, and the newest message's own choice when
		// an Agent pin has to be validated against every identity it may restore.
		const latestSelection = nextChatSelection({ messages });
		const restored = restoreSelection({ messages, row: session });
		const lastMessageModel = latestSelection?.model;
		const isImportedSession =
			await sessionLifecycle.isSessionImported(sessionId);
		assertImportedSessionAgentIsAvailable(
			capabilities.getRegistry(),
			latestSelection?.persistedAgent ?? selectedPathRecords.at(-1)?.agentId,
			isImportedSession
		);
		const pluginRuntime =
			capabilities.getPluginRuntime?.() ?? currentPluginRuntime;
		const trustedRegistrations =
			pluginRuntime?.getProviderRegistrations() ?? [];
		if (agentPinSelection !== undefined) {
			for (const storedSelection of [session.model, lastMessageModel]) {
				if (storedSelection !== undefined) {
					resolveProviderModelSelectionForHost(
						storedSelection,
						trustedRegistrations
					);
				}
			}
		}
		const selection = providerModel ?? agentPinSelection ?? restored?.model;
		resolveProviderModelSelectionForHost(selection, trustedRegistrations);
	};
	const getOpenEntry = async (
		capabilities: SessionCapabilities,
		sessionHistory: SessionHistory,
		pluginSessionState: PluginSessionState,
		createHost: (
			options: Omit<SessionHostOptions, "storage">
		) => Promise<SessionHost>,
		sessionId: SessionId,
		executionMode: SessionHostOptions["executionMode"],
		providerModel: SessionHostOptions["providerModel"],
		providerCollection: SessionHostOptions["providerCollection"],
		view: boolean,
		autoContinue: boolean
	): Promise<ManagedHostEntry> => {
		while (true) {
			const entry = entries.get(sessionId);
			if (entry === undefined) {
				return createOpenEntry(
					capabilities,
					sessionHistory,
					pluginSessionState,
					createHost,
					sessionId,
					executionMode,
					providerModel,
					providerCollection,
					view,
					autoContinue
				);
			}
			const reusable = await reuseOpenEntry(entry, view, autoContinue);
			if (reusable !== undefined) {
				return reusable;
			}
		}
	};
	/** Takes a place for an operation, or throws why it cannot run now. */
	const acquire = (
		action: SessionHostAction,
		sessionId?: SessionId
	): (() => void) => {
		const result = admission.acquire(operationFor(action), sessionId);
		if (result.kind === "refused") {
			throw new SessionHostBusyError(action, result.blockedBy, sessionId);
		}
		return result.release;
	};
	const openHost: SessionHostManager["openHost"] = async ({
		autoContinue = true,
		capabilities,
		executionMode,
		providerModel,
		providerCollection,
		agentPinSelection,
		sessionId,
		storage,
		view = false,
	}) => {
		const sessionCatalog: SessionCatalog = storage;
		const sessionHistory: SessionHistory = storage;
		const sessionLifecycle: SessionLifecycle = storage;
		const pluginSessionState: PluginSessionState = storage;
		const createHost = (
			hostOptions: Omit<SessionHostOptions, "storage">
		): Promise<SessionHost> => createSessionHost({ ...hostOptions, storage });
		let providerCollectionTransferred = false;
		let releaseOpening: (() => void) | undefined;
		try {
			releaseOpening = acquire("open", sessionId);
			if (
				entries.get(sessionId) === undefined ||
				providerModel !== undefined ||
				agentPinSelection !== undefined
			) {
				await assertProviderModelSelectionBeforeHost(
					capabilities,
					sessionCatalog,
					sessionHistory,
					sessionLifecycle,
					sessionId,
					providerModel,
					agentPinSelection
				);
			}
			if (providerCollection !== undefined && entries.has(sessionId)) {
				throw new Error(
					"A prevalidated ProviderCollection cannot be attached to an existing Session Host."
				);
			}
			providerCollectionTransferred = providerCollection !== undefined;
			const entry = await getOpenEntry(
				capabilities,
				sessionHistory,
				pluginSessionState,
				createHost,
				sessionId,
				executionMode,
				providerModel ?? agentPinSelection,
				providerCollection,
				view,
				autoContinue
			);
			return entry.opening;
		} finally {
			releaseOpening?.();
			if (!providerCollectionTransferred) {
				await providerCollection?.close().catch(() => undefined);
			}
		}
	};
	const releaseView: SessionHostManager["releaseView"] = async (sessionId) => {
		const entry = entries.get(sessionId);
		if (entry === undefined) {
			return;
		}
		entry.views = Math.max(0, entry.views - 1);
		await maybeUnload(entry);
	};
	const shutdownAll: SessionHostManager["shutdownAll"] = () => {
		if (shutdownPromise !== undefined) {
			return shutdownPromise;
		}
		const closing = (async () => {
			await admission.close();
			const opened = await Promise.allSettled(
				[...entries.values()].map((entry) => entry.opening)
			);
			const hosts = opened.flatMap((result) =>
				result.status === "fulfilled" ? [result.value] : []
			);
			await Promise.allSettled(hosts.map((host) => host.shutdown()));
			await Promise.allSettled(
				[...entries.values()].map((entry) =>
					entry.pluginRuntime?.stopSession(entry.pluginSessionContext)
				)
			);
			for (const entry of entries.values()) {
				entry.unsubscribeEvents?.();
				entry.unsubscribeSnapshot?.();
				entry.unsubscribeBackgroundWork?.();
			}
			entries.clear();
		})();
		shutdownPromise = closing;
		return closing;
	};
	const tryAcquireSessionWork: SessionHostManager["tryAcquireSessionWork"] = (
		sessionId
	) => {
		const result = admission.acquire("work", sessionId);
		if (result.kind === "refused") {
			return {
				error: new SessionHostBusyError("work", result.blockedBy, sessionId),
				kind: "rejected",
			};
		}
		return Object.freeze({
			kind: "admitted" as const,
			release: () => {
				result.release();
				const entry =
					sessionId === undefined ? undefined : entries.get(sessionId);
				if (entry?.unloadAfterWork) {
					// More work may still be running; unloading then waits for it too.
					entry.unloadAfterWork = false;
					void maybeUnload(entry);
				}
			},
		});
	};
	const assertIdleForReload: SessionHostManager["assertIdleForReload"] =
		async () => {
			if (shutdownPromise !== undefined) {
				throw new SessionHostBusyError("reload", "shutdown");
			}
			for (const entry of entries.values()) {
				assertHostIdle(entry, "reload");
			}
		};
	const updateEntryPluginRuntime = (
		openEntries: readonly ManagedHostEntry[],
		runtime: PluginRuntime
	): void => {
		for (const entry of openEntries) {
			entry.unsubscribeBackgroundWork?.();
			entry.pluginRuntime = runtime;
			entry.unsubscribeBackgroundWork = runtime.onBackgroundWorkChange(
				entry.sessionId,
				() => {
					void maybeUnload(entry);
				}
			);
		}
		currentPluginRuntime = runtime;
	};
	const commitProviderCompositionWithoutPlugins = async (
		openEntries: readonly ManagedHostEntry[],
		runtime: PluginRuntime
	): Promise<void> => {
		const safeCompositions: PreparedSessionProviderComposition[] = [];
		try {
			for (const entry of openEntries) {
				if (entry.host?.prepareProviderComposition === undefined) {
					continue;
				}
				safeCompositions.push(
					await entry.host.prepareProviderComposition(runtime, {
						includePluginProviders: false,
					})
				);
			}
			await Promise.all(
				safeCompositions.map((composition) => composition.commit())
			);
		} catch {
			await Promise.allSettled(
				safeCompositions.map((composition) => composition.discard())
			);
			await Promise.allSettled(
				openEntries.flatMap((entry) =>
					entry.host?.failProviderCompositionClosed === undefined
						? []
						: [entry.host.failProviderCompositionClosed()]
				)
			);
		}
	};
	const startReplacementPluginSessions = async (
		runtime: PluginRuntime,
		openEntries: readonly ManagedHostEntry[],
		trustChanged: boolean
	): Promise<boolean> => {
		const started: ManagedHostEntry[] = [];
		try {
			for (const entry of openEntries) {
				started.push(entry);
				await runtime.startSession(
					entry.pluginSessionContext,
					entry.pluginSessionStatePersistence,
					entry.pluginSessionHistoryPersistence
				);
			}
			return true;
		} catch (error) {
			await Promise.allSettled(
				started.map((entry) => runtime.stopSession(entry.pluginSessionContext))
			);
			if (!trustChanged) {
				throw error;
			}
			await commitProviderCompositionWithoutPlugins(openEntries, runtime);
			updateEntryPluginRuntime(openEntries, runtime);
			return false;
		}
	};
	const replacePluginRuntime: SessionHostManager["replacePluginRuntime"] =
		async (runtime, { trustChanged = false } = {}) => {
			if (!admission.isReloading()) {
				throw new Error(
					"Plugin runtime replacement requires a resource reload."
				);
			}
			await assertIdleForReload();
			const openEntries = [...entries.values()];
			if (
				!(await startReplacementPluginSessions(
					runtime,
					openEntries,
					trustChanged
				))
			) {
				return;
			}

			if (!trustChanged && runtime === currentPluginRuntime) {
				updateEntryPluginRuntime(openEntries, runtime);
				return;
			}

			const prepared: PreparedSessionProviderComposition[] = [];
			try {
				for (const entry of openEntries) {
					if (entry.host?.prepareProviderComposition === undefined) {
						continue;
					}
					prepared.push(await entry.host.prepareProviderComposition(runtime));
				}
			} catch (error) {
				await Promise.allSettled(
					prepared.map((composition) => composition.discard())
				);
				if (!trustChanged) {
					await Promise.allSettled(
						openEntries.map((entry) =>
							runtime.stopSession(entry.pluginSessionContext)
						)
					);
					throw error;
				}
				await commitProviderCompositionWithoutPlugins(openEntries, runtime);
				updateEntryPluginRuntime(openEntries, runtime);
				return;
			}

			await Promise.all(prepared.map((composition) => composition.commit()));
			updateEntryPluginRuntime(openEntries, runtime);
		};
	const closeEntryForLifecycle = async (
		entry: ManagedHostEntry
	): Promise<void> => {
		const host = entry.host;
		if (host === undefined) {
			throw new SessionHostBusyError("delete", "opening", entry.sessionId);
		}
		const closing = host.shutdown();
		entry.closing = closing;
		try {
			await closing;
		} finally {
			await entry.pluginRuntime?.stopSession(entry.pluginSessionContext);
			entry.unsubscribeEvents?.();
			entry.unsubscribeSnapshot?.();
			entry.unsubscribeBackgroundWork?.();
			if (entries.get(entry.sessionId) === entry) {
				entries.delete(entry.sessionId);
			}
		}
	};
	const unloadIfUnused = (entry: ManagedHostEntry | undefined): void => {
		if (entry?.views === 0) {
			void maybeUnload(entry);
		}
	};
	const runExclusive = async <Result>(
		action: ExclusiveAction,
		sessionId: SessionId,
		run: (entry: ManagedHostEntry | undefined) => Promise<Result>
	): Promise<Result> => {
		const release = acquire(action, sessionId);
		const entry = entries.get(sessionId);
		try {
			if (entry !== undefined) {
				assertHostIdle(entry, action);
			}
		} catch (error) {
			// A refusal changes nothing, so it must not unload the Host either.
			release();
			throw error;
		}
		try {
			return await run(entry);
		} finally {
			release();
			unloadIfUnused(entries.get(sessionId));
		}
	};
	const withIdleForSessionLifecycle: SessionHostManager["withIdleForSessionLifecycle"] =
		(sessionId, action, operation = "delete") =>
			runExclusive(operation, sessionId, async (entry) => {
				if (operation === "export") {
					return action({ existingHostWriter: entry !== undefined });
				}
				if (entry !== undefined) {
					await closeEntryForLifecycle(entry);
				}
				return action({ existingHostWriter: false });
			});
	const withIdleForSessionFork: SessionHostManager["withIdleForSessionFork"] = (
		sessionId,
		action
	) => runExclusive("fork", sessionId, (entry) => action(entry?.host));
	const withIdleForSessionContextEdit: SessionHostManager["withIdleForSessionContextEdit"] =
		(sessionId, action) =>
			runExclusive("context-edit", sessionId, (entry) => action(entry?.host));
	const withIdleForSessionNavigation: SessionHostManager["withIdleForSessionNavigation"] =
		(sessionId, request, action) => {
			const { operationId, targetEntryId } = request;
			return runExclusive("navigation", sessionId, async (entry) => {
				const host = entry?.host;
				if (host === undefined || entry === undefined) {
					return action(host);
				}
				const sessionHistory = entry.sessionHistory;
				const previousPath =
					await sessionHistory.readSessionHistoryPath(sessionId);
				const navigationContext: PluginSessionHistoryNavigationInputContext = {
					...entry.pluginSessionContext,
					fromEntryId: previousPath.activeLeafId,
					historyGeneration: previousPath.historyGeneration,
					operationId,
					toEntryId: targetEntryId,
				};
				const selectedTargetExists =
					targetEntryId === null ||
					(await sessionHistory.hasSessionHistoryEntry(
						sessionId,
						targetEntryId
					));
				if (selectedTargetExists) {
					const rejection = await runBeforeHistoryNavigationHook(
						entry,
						navigationContext
					);
					if (rejection !== null) {
						return rejection;
					}
				}
				const outcome = await action(host);
				return completeHistoryNavigation(
					entry,
					host,
					sessionHistory,
					previousPath,
					operationId,
					outcome
				);
			});
		};
	const withIdleForReload: SessionHostManager["withIdleForReload"] = async (
		action
	) => {
		const release = acquire("reload");
		try {
			await assertIdleForReload();
			return await action();
		} finally {
			release();
			for (const entry of entries.values()) {
				unloadIfUnused(entry);
			}
		}
	};

	return {
		assertIdleForReload,
		tryAcquireSessionWork,
		withIdleForSessionLifecycle,
		withIdleForSessionFork,
		withIdleForSessionContextEdit,
		withIdleForSessionNavigation,
		withIdleForReload,
		replacePluginRuntime,
		onEvent: (listener) => {
			eventListeners.add(listener);
			return () => eventListeners.delete(listener);
		},
		openHost,
		releaseView,
		shutdownAll,
	};
};

export const withSessionManagerWork = async <Result>(
	manager: Pick<SessionHostManager, "tryAcquireSessionWork">,
	action: () => Promise<Result>,
	sessionId?: SessionId
): Promise<Result> => {
	const admission = manager.tryAcquireSessionWork(sessionId);
	if (admission.kind === "rejected") {
		throw admission.error;
	}
	try {
		return await action();
	} finally {
		admission.release();
	}
};

export const getInteractiveSessionHostManager = (
	pluginRuntime?: PluginRuntime
): SessionHostManager => {
	interactiveManager ??= createSessionHostManager(pluginRuntime);
	return interactiveManager;
};

export const resetInteractiveSessionHostManager = async (): Promise<void> => {
	await interactiveManager?.shutdownAll();
	interactiveManager = undefined;
};
