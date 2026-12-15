import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type SessionRecord,
	type SessionSubmissionStatus,
	type SubmissionId,
	toAgentTurnId,
	toSessionMessageId,
	toSessionRecordId,
	toSubmissionId,
} from "@wincode/agent-core";
import type { ThinkingLevel } from "@wincode/ai";
import { isCode, omitUndefined } from "@wincode/utils";
import { randomUUIDv7 } from "bun";
import type { ProviderModelSelection } from "@/modules/providers/provider-model-selection";
import type { EditMode } from "@/modules/tools";
import {
	type CompactionId,
	isValidSessionHistoryEntryId,
	isValidSessionId,
	type SessionHistoryEntryId,
	type SessionId,
	toCompactionId,
	toSessionHistoryEntryId,
	toSessionId,
} from "@/shared/identifiers";
import { throwIfAborted } from "@/shared/utils/abort";
import type {
	AppendSessionCompactionInput,
	SessionCompaction,
} from "../compaction/types";
import { assertCompactionMessageReferences } from "../compaction/validation";
import {
	type SessionContextEdit,
	sessionContextEditSchema,
} from "../context-edits";
import { withSubmissionStatus } from "../message";
import type {
	SessionBundleExportScope,
	SessionBundleImportResult,
} from "../session-bundle-contract";
import { assessSessionForkCheckpoint } from "../session-fork-checkpoint-validation";
import { isValidSessionLogIdentifier } from "../session-log-identifiers";
import type {
	Session,
	SessionCatalogPage,
	SessionHistoryNavigationRequest,
	SessionHistoryPage,
	SessionHistoryPath,
	SessionHistoryTreeEntry,
	SessionHistoryTreePage,
	SessionPageOptions,
} from "../session-pagination-types";
import {
	copyPluginSessionHistoryPayload,
	type PluginSessionHistoryAppendInput,
	type PluginSessionHistoryAppendResult,
	type PluginSessionHistoryEntry,
	type PluginSessionHistoryPage,
	validatePluginSessionHistoryPluginId,
	validatePluginSessionHistoryType,
} from "../session-plugin-history";
import {
	type PluginSessionStateMutation,
	type PluginSessionStateMutationResult,
	type PluginSessionStateRecord,
	serializePluginSessionStateValue,
	validatePluginSessionStateKey,
	validatePluginSessionStatePluginId,
	validatePluginSessionStateSchemaVersion,
} from "../session-plugin-state";
import {
	type SessionWriteOutcome,
	SessionWriteOutcomeError,
	type SessionWriteReceipt,
} from "../session-write-outcome";
import type {
	SessionStatistics,
	SessionStatisticsOptions,
} from "../usage/session-statistics";
import {
	buildSessionStatistics,
	type SessionStatisticsHistoryPath,
} from "../usage/session-statistics";
import {
	type AttachmentExternalizationLease,
	type AttachmentIngestLease,
	type AttachmentMaintenanceReport,
	digestBytes,
	type SessionAttachmentStore,
} from "./attachment-store";
import type { SessionJsonlProjectionStore } from "./drizzle-session-store";
import { parseSessionLogFileName, resolveSessionLogFilePath } from "./path";
import {
	type ProjectedSessionStateRead,
	sessionHistoryTreeProjectionLogId,
} from "./projected-session";
import {
	type PreparedSessionBundleExport,
	type PreparedSessionBundleImport,
	prepareSessionBundleImport,
	SessionBundleImportConflictError,
	type SessionBundleImportFileSystem,
	SessionBundleImportIndeterminateError,
	SessionBundleValidationError,
	validateSessionBundleLog,
} from "./session-bundle";
import type {
	CreateSessionUsageEntryInput,
	SessionCatalog,
	SessionCatalogIssue,
	SessionCatalogResult,
	SessionUsageEntry,
} from "./session-catalog";
import {
	createSessionLogEvent,
	decodeSessionLog,
	encodeCanonicalSessionJson,
	encodeSessionLogLine,
	isSessionHistoryEntryEventType,
	parseSessionCompactionPayload,
	parseSessionContextEditPayload,
	parseSessionForkedPayload,
	parseSessionSubmissionStatusPayload,
	recordFromSessionLogEntry,
	type SessionBundleBranchProvenance,
	type SessionForkedPayload,
	type SessionLogEntry,
	type SessionLogEnvelope,
	SessionLogError,
	type SessionLogState,
	type SessionProjectionCursor,
	selectedSessionHistoryPathFromLog,
	sessionHistoryEntryIdForOperation,
	sessionHistoryEntryIdForRecord,
	sessionLogOperationDigest,
	sessionProjectionMatchesState,
	toSessionForkProvenance,
} from "./session-jsonl-codec";
import { rebuildSessionJsonlProjection } from "./session-jsonl-rebuild";
import type {
	CreateEmptySessionInput,
	CreateSessionInput,
	SessionDeletionOutcome,
	SessionForkCheckpoint,
	SessionForkResult,
	SessionLifecycle,
	UpdateSessionInput,
} from "./session-lifecycle";
import {
	assertSameSessionWriteIntent,
	type CommittedLogEntry,
	clearSessionForkAction,
	clearSessionForkIntent,
	createSessionLogFile,
	creationDigest,
	deletionReceiptFromEntry,
	ensureDirectoryDurable,
	ensureDurableReceipt,
	equalBytes,
	findOperation,
	firstDifferentByteOffset,
	indeterminateLogWriteError,
	isCanonicalTimestamp,
	isSessionHistoryWrite,
	lockKey,
	operationIdFileStem,
	readExistingSessionLog,
	readLog,
	readSessionForkIntent,
	readSessionImportActivationMarker,
	readSessionWriteIntent,
	removeSessionImportActivationMarker,
	type SessionCreation,
	type SessionDeletionReceipt,
	type SessionForkAction,
	SessionForkError,
	type SessionForkIntent,
	type SessionImportActivationMarker,
	type SessionLogFileIo,
	type SessionWrite,
	type SessionWriteIntent,
	type StagedSessionLog,
	sessionControlRoot,
	sessionDeletionOperationId,
	sessionHistoryReferencesForWrite,
	sessionLogFor,
	stageSessionLog,
	syncAndVerifyLogPrefix,
	syncDirectoryAfterDurablePublication,
	toReceipt,
	validSessionId,
	writeDeletedMarker,
	writeSessionImportActivationMarker,
} from "./session-log";
import {
	deriveSessionLog,
	historyEntryIdFromSessionLogEntry,
	sessionRecordsOnHistoryPath,
} from "./session-log-derivation";
import {
	decodeSessionHistoryReadPointToken,
	decodeSessionPageToken,
	encodeSessionPageToken,
	parseSessionPageLimit,
	type SessionCatalogPageCursor,
	type SessionHistoryPageCursor,
	type SessionHistoryTreePageCursor,
	type SessionHistoryTreeReadPoint,
	SessionPaginationError,
} from "./session-pagination";
import { buildUserSessionRecord } from "./session-record";
import type {
	CommitSessionRecordInput,
	SessionSubmissionRecordReceipt,
	UpdateSessionSubmissionInput,
} from "./session-records";
import type { SessionStorage } from "./session-storage";
import {
	acquireSessionWriterLock,
	SessionInUseError,
	type SessionWriterLock,
	SessionWriterLockFailureError,
	type SessionWriterLockOptions,
	withSessionCatalogLifecycleGate,
} from "./session-writer-lock";

export type SessionJsonlStoreTestObserver = Readonly<{
	onSessionHistoryTreeReadPointValidated?: (
		sessionId: SessionId
	) => void | Promise<void>;
	onPluginWriteGenerationValidated?: (
		write: SessionWrite
	) => void | Promise<void>;
	onSessionDeletionWriterOperationEnqueued?: () => void;
}>;

export class SessionCleanupPendingError extends Error {
	readonly code = "session_cleanup_pending" as const;
	readonly operationIds: readonly string[];

	constructor(operationIds: readonly string[], cause?: unknown) {
		super(
			"Session lifecycle cleanup is committed but has not completed.",
			cause === undefined ? undefined : { cause }
		);
		this.name = "SessionCleanupPendingError";
		this.operationIds = operationIds;
	}
}

export class SessionBundleExportCleanupError extends Error {
	readonly code = "session_export_cleanup_failed" as const;

	constructor(cause: unknown) {
		super(
			"Session bundle export finished with an attachment pin or writer cleanup failure.",
			{ cause }
		);
		this.name = "SessionBundleExportCleanupError";
	}
}

export const isCommittedProjectionBlocked = (error: unknown): boolean => {
	const seen = new Set<Error>();
	let current = error;
	while (current instanceof Error && !seen.has(current)) {
		if (
			current instanceof SessionWriteOutcomeError &&
			current.outcome.kind === "committed" &&
			current.outcome.projection === "blocked"
		) {
			return true;
		}
		seen.add(current);
		current = current.cause;
	}
	return false;
};

export const isSessionWriteIndeterminate = (error: unknown): boolean => {
	const seen = new Set<Error>();
	let current = error;
	while (current instanceof Error && !seen.has(current)) {
		if (
			(current instanceof SessionWriteOutcomeError &&
				current.outcome.kind === "indeterminate") ||
			(current instanceof SessionLogError &&
				current.code === "session_log_write_indeterminate") ||
			Reflect.get(current, "code") === "session_log_write_indeterminate"
		) {
			return true;
		}
		seen.add(current);
		current = current.cause;
	}
	return false;
};

export type SessionStorageError = Readonly<{
	code: string;
	message: string;
	writeOutcome?: SessionWriteOutcome;
}>;

export const projectSessionStorageError = (
	error: Error | null
): SessionStorageError | null => {
	if (error instanceof SessionWriteOutcomeError) {
		return {
			code: error.code,
			message: error.message,
			writeOutcome: error.outcome,
		};
	}
	if (error instanceof SessionLogError) {
		return { code: error.code, message: error.message };
	}
	return null;
};

export const sessionWriteOutcomeFromError = (
	operationId: string,
	error: unknown
): SessionWriteOutcome => {
	if (error instanceof SessionWriteOutcomeError) {
		return error.outcome;
	}
	let code = "session_write_failed";
	if (
		error instanceof SessionLogError ||
		error instanceof SessionInUseError ||
		error instanceof SessionWriterLockFailureError
	) {
		code = error.code;
	} else if (
		error instanceof Error &&
		typeof Reflect.get(error, "code") === "string"
	) {
		code = Reflect.get(error, "code");
	} else if (error instanceof Error && error.message === "Session not found") {
		code = "session_not_found";
	}
	const message =
		error instanceof Error ? error.message : "Session write failed.";
	const resolvedOperationId =
		error instanceof SessionLogError
			? (error.operationId ?? operationId)
			: operationId;
	const failure = { code, message };
	if (code === "session_log_write_indeterminate") {
		return {
			error: failure,
			kind: "indeterminate",
			operationId: resolvedOperationId,
			requiresReconciliation: true,
		};
	}
	return {
		error: failure,
		kind: "not-committed",
		operationId: resolvedOperationId,
		retryDisposition:
			code === "session_operation_conflict" ||
			code === "session_log_corrupt" ||
			code === "session_log_truncated" ||
			code === "session_log_version_unsupported" ||
			code === "session_checkpoint_unsupported" ||
			code === "session_deleted" ||
			code === "invalid-boundary" ||
			code === "session_not_found" ||
			code === "session-recovery-required"
				? "do-not-retry"
				: "same-operation",
	};
};

export const requireSessionWriteReady = (
	outcome: SessionWriteOutcome
): SessionWriteReceipt => {
	if (outcome.kind === "committed" && outcome.projection === "ready") {
		return outcome;
	}
	throw new SessionWriteOutcomeError(outcome);
};

type ExpectedPluginHistoryGeneration = Readonly<{
	generation: number;
	message: string;
}>;

const initialRecordFor = (
	input: CreateSessionInput,
	sessionId: SessionId
): SessionRecord => {
	const record = buildUserSessionRecord({
		agentId: input.agent,
		message: input.message,
		model: input.message.metadata?.model ?? input.model,
		thinkingLevel: input.message.metadata?.thinkingLevel ?? input.thinkingLevel,
		turnId: input.turnId,
	});
	return {
		...record,
		id: toSessionRecordId(`initial-${validSessionId(sessionId)}`),
	};
};

const titleFor = (input: CreateSessionInput): string => {
	for (const part of input.message.parts) {
		if (part.type === "text" && part.text.trim()) {
			return part.text.trim();
		}
	}
	return "Untitled Session";
};

const initialCreation = (
	input: CreateEmptySessionInput,
	createdAt: Date
): SessionCreation => ({
	createdAt,
	createdAtIsExplicit: input.createdAt !== undefined,
	editMode: "hashline",
	lastMessageAt: null,
	model: input.model,
	pinned: false,
	thinkingLevel: input.thinkingLevel,
	title: "Untitled Session",
});

const toForkReceipt = (
	entry: SessionLogEntry,
	operationId: string,
	projection: SessionWriteReceipt["projection"]
): SessionWriteReceipt => ({
	...toReceipt(entry, projection),
	operationId,
});

const compactionForAppend = (
	input: AppendSessionCompactionInput,
	id: CompactionId,
	operationId: string,
	state: SessionLogState
): Readonly<{
	compaction: SessionCompaction;
	payload: Readonly<Record<string, unknown>>;
}> => {
	const existingPayload = state.entries.find(
		({ envelope }) => envelope.operationId === operationId
	)?.envelope.payload;
	const sequence =
		existingPayload === undefined
			? state.entries
					.filter(({ envelope }) => envelope.type === "compaction.committed")
					.reduce(
						(latest, { envelope }) =>
							Math.max(latest, Number(envelope.payload.sequence)),
						0
					) + 1
			: Number(existingPayload.sequence);
	const createdAt =
		input.createdAt ??
		(existingPayload === undefined
			? new Date()
			: new Date(String(existingPayload.createdAt)));
	const completedAt =
		input.completedAt ??
		(existingPayload === undefined
			? createdAt
			: new Date(String(existingPayload.completedAt)));
	const priorCompactionId =
		input.priorCompactionId ??
		(existingPayload?.priorCompactionId == null
			? undefined
			: toCompactionId(String(existingPayload.priorCompactionId)));
	const firstKeptAssistantPartIndex =
		input.firstKeptAssistantPartIndex ??
		(existingPayload?.firstKeptAssistantPartIndex == null
			? undefined
			: Number(existingPayload.firstKeptAssistantPartIndex));
	const focus =
		input.focus ??
		(typeof existingPayload?.focus === "string"
			? existingPayload.focus
			: undefined);
	const summarizationThinkingLevel =
		input.summarizationThinkingLevel ??
		(existingPayload?.summarizationThinkingLevel == null
			? undefined
			: (existingPayload.summarizationThinkingLevel as
					| SessionCompaction["summarizationThinkingLevel"]
					| undefined));
	const summarizationUsage =
		input.summarizationUsage ??
		(existingPayload?.summarizationUsage == null
			? undefined
			: (existingPayload.summarizationUsage as
					| SessionCompaction["summarizationUsage"]
					| undefined));
	const { externalizationLease: _externalizationLease, ...compactionInput } =
		input;
	const compaction: SessionCompaction = {
		...compactionInput,
		completedAt,
		createdAt,
		firstKeptAssistantPartIndex,
		focus,
		id,
		priorCompactionId,
		sequence,
		summarizationThinkingLevel,
		summarizationUsage,
	};
	return {
		compaction,
		payload: {
			completedAt: compaction.completedAt.toISOString(),
			createdAt: compaction.createdAt.toISOString(),
			estimatedTokensAfter: compaction.estimatedTokensAfter,
			firstKeptAssistantPartIndex:
				compaction.firstKeptAssistantPartIndex ?? null,
			firstKeptUiMessageId: compaction.firstKeptUiMessageId,
			focus: compaction.focus ?? null,
			id: compaction.id,
			priorCompactionId: compaction.priorCompactionId ?? null,
			sequence: compaction.sequence,
			summarizationModel: compaction.summarizationModel,
			summarizationThinkingLevel: compaction.summarizationThinkingLevel ?? null,
			summarizationUsage: compaction.summarizationUsage ?? null,
			summary: compaction.summary,
			tokensBefore: compaction.tokensBefore,
			trigger: compaction.trigger,
			throughMessageUiId: compaction.throughMessageUiId,
		},
	};
};

type SessionSubmissionRecordMatch = Readonly<{
	entry: SessionLogEntry;
	message: SessionRecord["messages"][number];
	recordId: SessionRecord["id"];
}>;

type SessionHistoryTreeSnapshot = Readonly<{
	afterSequence: number;
	readPoint: SessionHistoryTreeReadPoint;
	snapshotByteOffset: number;
	snapshotSequence: number;
}>;

type CachedSessionHistoryTreeSnapshot = Readonly<{
	activeLeafId: SessionHistoryEntryId | null;
	historyGeneration: number;
	device: number;
	entries: readonly SessionHistoryTreeEntry[];
	inode: number;
	logPath: string;
	mtimeMs: number;
	ctimeMs: number;
	fileSize: number;
	snapshotByteOffset: number;
	readPoint: SessionHistoryTreeReadPoint;
}>;

// Reuse validated tree snapshots across cursor pages while bounding the number
// of snapshots retained by this store.
const MAX_CACHED_SESSION_HISTORY_TREES = 4;

const sessionHistoryTreeSnapshotCacheKey = (
	readPoint: Pick<
		SessionHistoryTreeReadPoint,
		"sessionId" | "logId" | "readPointSequence" | "lastHash"
	>
): string =>
	`${readPoint.sessionId}\0${readPoint.logId}\0${readPoint.readPointSequence}\0${readPoint.lastHash}`;

const resolveSessionHistoryTreeSnapshot = (
	state: SessionLogState,
	sessionId: SessionId,
	cursor: SessionHistoryTreePageCursor | undefined,
	projectionId: string,
	generation: number
): SessionHistoryTreeSnapshot => {
	const readPointSequence = state.nextSequence - 1;
	if (cursor === undefined) {
		return {
			afterSequence: 0,
			readPoint: {
				kind: "history-tree-read-point",
				lastHash: state.lastHash,
				logId: sessionHistoryTreeProjectionLogId(
					sessionId,
					state.logId,
					projectionId,
					generation
				),
				readPointSequence,
				sessionId,
				version: 1,
			},
			snapshotByteOffset: state.nextOffset,
			snapshotSequence: readPointSequence,
		};
	}
	const snapshotEntry = state.entries.find(
		({ envelope }) => envelope.sequence === cursor.readPointSequence
	);
	if (
		cursor.sessionId !== sessionId ||
		cursor.logId !==
			sessionHistoryTreeProjectionLogId(
				sessionId,
				state.logId,
				projectionId,
				generation
			) ||
		cursor.readPointSequence > readPointSequence ||
		cursor.afterSequence > cursor.readPointSequence ||
		snapshotEntry?.envelope.entryHash !== cursor.lastHash ||
		snapshotEntry === undefined
	) {
		throw new SessionPaginationError(
			"cursor_expired",
			"Session history tree snapshot is no longer available."
		);
	}
	return {
		afterSequence: cursor.afterSequence,
		readPoint: {
			kind: "history-tree-read-point",
			lastHash: cursor.lastHash,
			logId: cursor.logId,
			readPointSequence: cursor.readPointSequence,
			sessionId: cursor.sessionId,
			version: 1,
		},
		snapshotByteOffset: snapshotEntry.endOffset,
		snapshotSequence: cursor.readPointSequence,
	};
};

type SessionHistoryTreeEnvelopeProjection = Readonly<{
	activeLeafId?: SessionHistoryEntryId | null;
	entry?: SessionHistoryTreeEntry;
	historyGeneration?: number;
}>;

const sessionHistoryEntryIdFromPayload = (
	value: unknown
): SessionHistoryEntryId => {
	if (typeof value !== "string") {
		throw new Error("Session history event has an invalid entry ID.");
	}
	return toSessionHistoryEntryId(value);
};

const sessionHistoryEntryIdOrNullFromPayload = (
	value: unknown
): SessionHistoryEntryId | null =>
	value === null ? null : sessionHistoryEntryIdFromPayload(value);

const projectSessionHistoryTreeEnvelope = (
	envelope: SessionLogEnvelope
): SessionHistoryTreeEnvelopeProjection => {
	switch (envelope.type) {
		case "session.created": {
			const record = envelope.payload.initialRecord as
				| SessionRecord
				| undefined;
			return {
				activeLeafId: sessionHistoryEntryIdOrNullFromPayload(
					envelope.payload.activeLeafId
				),
				...(record === undefined
					? {}
					: {
							entry: {
								createdAt: new Date(envelope.timestamp),
								id: sessionHistoryEntryIdFromPayload(
									envelope.payload.initialHistoryEntryId
								),
								kind: "record",
								parentEntryId: null,
								record,
								recordId: record.id,
								selectedPath: false,
								sequence: envelope.sequence,
								...omitUndefined({
									sessionModel: envelope.payload.model as
										| ProviderModelSelection
										| undefined,
									sessionThinkingLevel: envelope.payload.thinkingLevel as
										| ThinkingLevel
										| undefined,
								}),
							},
						}),
			};
		}
		case "session.history-navigated":
			return {
				activeLeafId: sessionHistoryEntryIdOrNullFromPayload(
					envelope.payload.activeLeafId
				),
				historyGeneration: envelope.sequence,
			};
		case "context.edited": {
			const edit = parseSessionContextEditPayload(envelope.payload);
			return {
				activeLeafId: sessionHistoryEntryIdFromPayload(
					envelope.payload.activeLeafId
				),
				entry: {
					createdAt: new Date(envelope.timestamp),
					id: sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					kind: "context-edit",
					operation: edit.replacement === null ? "omit" : "replace",
					operationId: edit.operationId,
					parentEntryId: sessionHistoryEntryIdOrNullFromPayload(
						envelope.payload.parentEntryId
					),
					selectedPath: false,
					sequence: envelope.sequence,
					targetId: edit.targetId,
				},
			};
		}
		case "submission.status-updated": {
			const status = parseSessionSubmissionStatusPayload(envelope.payload);
			return {
				activeLeafId: sessionHistoryEntryIdFromPayload(
					envelope.payload.activeLeafId
				),
				entry: {
					createdAt: new Date(envelope.timestamp),
					id: sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					kind: "submission-status",
					...omitUndefined({ failure: status.failure }),
					messageId: toSessionMessageId(status.messageId),
					parentEntryId: sessionHistoryEntryIdOrNullFromPayload(
						envelope.payload.parentEntryId
					),
					recordId: toSessionRecordId(status.recordId),
					selectedPath: false,
					sequence: envelope.sequence,
					status: status.status as SessionSubmissionStatus,
					submissionId: status.submissionId,
				},
			};
		}
		case "compaction.committed": {
			const compaction = parseSessionCompactionPayload(envelope.payload);
			return {
				activeLeafId: sessionHistoryEntryIdFromPayload(
					envelope.payload.activeLeafId
				),
				entry: {
					compactionId: toCompactionId(compaction.id),
					createdAt: new Date(envelope.timestamp),
					id: sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					kind: "compaction",
					parentEntryId: sessionHistoryEntryIdOrNullFromPayload(
						envelope.payload.parentEntryId
					),
					selectedPath: false,
					sequence: envelope.sequence,
					trigger: compaction.trigger,
				},
			};
		}
		case "record.committed": {
			const record = envelope.payload.record as SessionRecord;
			return {
				activeLeafId: sessionHistoryEntryIdFromPayload(
					envelope.payload.activeLeafId
				),
				entry: {
					createdAt: new Date(envelope.timestamp),
					id: sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					kind: "record",
					parentEntryId: sessionHistoryEntryIdOrNullFromPayload(
						envelope.payload.parentEntryId
					),
					record,
					recordId: record.id,
					selectedPath: false,
					sequence: envelope.sequence,
					...omitUndefined({
						sessionModel: envelope.payload.sessionModel as
							| ProviderModelSelection
							| undefined,
						sessionThinkingLevel: envelope.payload.sessionThinkingLevel as
							| ThinkingLevel
							| undefined,
					}),
				},
			};
		}
		case "plugin.entry-appended":
			return {
				activeLeafId: sessionHistoryEntryIdFromPayload(
					envelope.payload.activeLeafId
				),
				entry: {
					createdAt: new Date(envelope.timestamp),
					id: sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					kind: "plugin-entry",
					parentEntryId: sessionHistoryEntryIdOrNullFromPayload(
						envelope.payload.parentEntryId
					),
					pluginId: envelope.payload.pluginId as string,
					selectedPath: false,
					sequence: envelope.sequence,
					type: envelope.payload.entryType as string,
				},
			};
		case "plugin.state-replaced":
		case "plugin.state-deleted":
			return {
				activeLeafId: sessionHistoryEntryIdFromPayload(
					envelope.payload.activeLeafId
				),
				entry: {
					createdAt: new Date(envelope.timestamp),
					id: sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					key: envelope.payload.key as string,
					kind: "plugin-state",
					operation:
						envelope.type === "plugin.state-replaced" ? "set" : "delete",
					parentEntryId: sessionHistoryEntryIdOrNullFromPayload(
						envelope.payload.parentEntryId
					),
					pluginId: envelope.payload.pluginId as string,
					schemaVersion: envelope.payload.schemaVersion as number,
					selectedPath: false,
					sequence: envelope.sequence,
				},
			};
		default:
			return {};
	}
};

const buildSessionHistoryTreeEntries = (
	state: SessionLogState,
	sessionId: SessionId,
	snapshotSequence: number
): Readonly<{
	activeLeafId: SessionHistoryEntryId | null;
	entries: readonly SessionHistoryTreeEntry[];
	historyGeneration: number;
}> => {
	const nodes: SessionHistoryTreeEntry[] = [];
	let activeLeafId: SessionHistoryEntryId | null = null;
	let historyGeneration = 0;
	for (const { envelope } of state.entries) {
		if (envelope.sequence > snapshotSequence) {
			break;
		}
		const projection = projectSessionHistoryTreeEnvelope(envelope);
		if (projection.entry !== undefined) {
			nodes.push(projection.entry);
		}
		if (projection.activeLeafId !== undefined) {
			activeLeafId = projection.activeLeafId;
		}
		if (projection.historyGeneration !== undefined) {
			historyGeneration = projection.historyGeneration;
		}
	}

	const { entryIds } = selectedSessionHistoryPathFromLog(
		state,
		sessionId,
		snapshotSequence
	);
	return {
		activeLeafId,
		entries: nodes.map((entry) => ({
			...entry,
			selectedPath: entryIds.has(entry.id),
		})),
		historyGeneration,
	};
};

const pageSessionHistoryTree = (
	{
		activeLeafId,
		entries,
		historyGeneration,
	}: Readonly<{
		activeLeafId: SessionHistoryEntryId | null;
		entries: readonly SessionHistoryTreeEntry[];
		historyGeneration: number;
	}>,
	readPoint: SessionHistoryTreeReadPoint,
	afterSequence: number,
	limit: number
): SessionHistoryTreePage => {
	let start = 0;
	let end = entries.length;
	while (start < end) {
		const middle = Math.floor((start + end) / 2);
		const entry = entries[middle];
		if (entry !== undefined && entry.sequence <= afterSequence) {
			start = middle + 1;
		} else {
			end = middle;
		}
	}
	const pageEntries = entries.slice(start, start + limit);
	const lastSequence = pageEntries.at(-1)?.sequence;
	const hasMore = start + pageEntries.length < entries.length;
	const nextCursor =
		hasMore && lastSequence !== undefined
			? encodeSessionPageToken({
					...readPoint,
					afterSequence: lastSequence,
					kind: "history-tree-page",
				})
			: undefined;
	return {
		activeLeafId,
		historyGeneration,
		// Caller mutations must not corrupt the cached snapshot used by later pages.
		entries: structuredClone(pageEntries),
		...omitUndefined({ nextCursor }),
		readPoint: encodeSessionPageToken(readPoint),
	};
};

const deriveBranchLog = (
	sourceSessionId: SessionId,
	source: SessionLogState
): Readonly<{
	logBytes: Uint8Array;
	sessionId: SessionId;
	source: SessionBundleBranchProvenance;
}> => {
	const provenance: SessionBundleBranchProvenance = {
		activeLeafId: selectedSessionHistoryPathFromLog(source, sourceSessionId)
			.activeLeafId,
		sourceSessionId,
	};
	const targetSessionId = toSessionId(randomUUIDv7());
	const { logBytes } = deriveSessionLog({
		bundleProvenance: provenance,
		createdAt: new Date().toISOString(),
		pathEndEntryId:
			provenance.activeLeafId === null
				? null
				: toSessionHistoryEntryId(provenance.activeLeafId),
		provenanceOperationId: `branch-provenance-${targetSessionId}`,
		source,
		sourceSessionId,
		targetSessionId,
		throughSequence: source.nextSequence - 1,
	});
	return { logBytes, sessionId: targetSessionId, source: provenance };
};

const findSessionSubmissionRecord = (
	entries: readonly SessionLogEntry[],

	sessionId: SessionId,
	submissionId: SubmissionId
): SessionSubmissionRecordMatch | undefined => {
	const matches = entries.flatMap((entry) => {
		const record = recordFromSessionLogEntry(entry);
		if (record === undefined) {
			return [];
		}
		const message = record.messages.find(
			(candidate) =>
				candidate.role === "user" &&
				candidate.metadata?.submissionId === submissionId
		);
		return message === undefined
			? []
			: [{ entry, message, recordId: record.id }];
	});
	if (matches.length > 1) {
		throw new SessionLogError(
			"session_log_corrupt",
			sessionId,
			"Session Submission identity is committed more than once."
		);
	}
	return matches[0];
};

const requirePublishedForkEntries = (
	state: SessionLogState,
	sourceSessionId: SessionId,
	checkpointRecordId: string,
	operationId: string,
	forkOperationLogId: string
): Readonly<{
	createdEntry: SessionLogEntry;
	forked: SessionForkedPayload;
	forkedEntry: SessionLogEntry;
}> => {
	const forkEntry = state.entries.find(
		({ envelope }) =>
			envelope.operationId === forkOperationLogId &&
			envelope.type === "session.forked"
	);
	const createdEntry = state.entries.find(
		({ envelope }) =>
			envelope.sequence === 1 && envelope.type === "session.created"
	);
	if (
		forkEntry?.envelope.type !== "session.forked" ||
		createdEntry?.envelope.type !== "session.created" ||
		forkEntry.envelope.payload.sourceSessionId !== sourceSessionId ||
		forkEntry.envelope.payload.sourceRecordId !== checkpointRecordId
	) {
		throw new SessionForkError(
			"session_operation_conflict",
			"Published Session does not match its durable fork operation intent.",
			sourceSessionId,
			operationId
		);
	}
	return {
		createdEntry,
		forked: parseSessionForkedPayload(forkEntry.envelope.payload),
		forkedEntry: forkEntry,
	};
};

export const createSessionJsonlStore = (
	projectionStore: SessionJsonlProjectionStore,
	logRoot: string,
	attachmentStore: SessionAttachmentStore,
	fileIo: SessionLogFileIo = {},
	testObserver?: SessionJsonlStoreTestObserver
): SessionStorage => {
	const projection = projectionStore.jsonlProjection;
	const sessionLog = sessionLogFor(logRoot, fileIo);

	const pendingCreationAttachmentLeases = new Map<
		SessionId,
		AttachmentExternalizationLease
	>();
	const pendingAttachmentLeases = new Map<
		SessionId,
		Set<{
			operationId: string;
			lease: AttachmentExternalizationLease;
		}>
	>();
	const heldWriterKeys = new Set<string>();
	const sessionHistoryTreeSnapshotCache = new Map<
		string,
		CachedSessionHistoryTreeSnapshot
	>();

	const withAppendQueues = async <Result>(
		sessionIds: readonly SessionId[],
		operation: () => Promise<Result>
	): Promise<Result> => await sessionLog.withAppendQueue(sessionIds, operation);

	const deletedMarkerPath = async (sessionId: SessionId): Promise<string> =>
		path.join(
			await sessionControlRoot(logRoot),
			"deleted",
			`${validSessionId(sessionId)}.json`
		);

	const checkDeletedMarker = async (sessionId: SessionId): Promise<void> => {
		try {
			await fs.access(await deletedMarkerPath(sessionId));
		} catch (error) {
			if (isCode(error, "ENOENT")) {
				return;
			}
			throw error;
		}
		throw new SessionLogError(
			"session_deleted",
			sessionId,
			"Session has a durable deletion marker and cannot be reopened."
		);
	};

	const projected = projectionStore.createProjectedSessionStore({
		assertNoUnresolvedOwnedSessionCreations: async (root) =>
			await assertNoUnresolvedOwnedSessionCreations(root),
		checkDeletedMarker: async (sessionId) =>
			await checkDeletedMarker(sessionId),
		hasPendingAttachmentRecovery: (sessionId) =>
			pendingCreationAttachmentLeases.has(sessionId) ||
			pendingAttachmentLeases.has(sessionId),
		log: sessionLog,
		reconcileDeletedSessionIfNeeded: async (sessionId) =>
			await reconcileDeletedSessionIfNeeded(sessionId),
		reconcileDeletedSessions: async () => await reconcileDeletedSessions(),
		reconcileSidecars: async (sessionId, logPath, bytes, state) =>
			await reconcileProjectionSessionSidecars(
				sessionId,
				logPath,
				bytes,
				state
			),
	});

	const assertSessionHistoryWorkspaceBinding = (
		sessionId: SessionId,
		cursor: SessionHistoryPageCursor | SessionHistoryTreePageCursor | undefined
	): void => {
		if (projection.isBoundToWorkspace(sessionId)) {
			return;
		}
		if (cursor !== undefined) {
			throw new SessionPaginationError(
				"cursor_expired",
				"Session history cursor expired because the Session was deleted."
			);
		}
		throw new Error("Session not found");
	};

	const assertSessionStatisticsWorkspaceBinding = (
		sessionId: SessionId,
		hasReadPoint: boolean
	): void => {
		if (projection.isBoundToWorkspace(sessionId)) {
			return;
		}
		if (hasReadPoint) {
			throw new SessionPaginationError(
				"cursor_expired",
				"Session statistics read point expired because the Session was deleted."
			);
		}
		throw new Error("Session not found");
	};

	const assertSessionWritable = async (sessionId: SessionId): Promise<void> => {
		await checkDeletedMarker(sessionId);
		if (projection.isBoundToAnotherWorkspace(sessionId)) {
			throw new Error("Session not found");
		}
	};

	const releasePendingCreationAttachmentLease = async (
		sessionId: SessionId,
		lease: AttachmentExternalizationLease
	): Promise<void> => {
		try {
			await lease.release();
		} catch {
			pendingCreationAttachmentLeases.set(sessionId, lease);
			return;
		}
		if (pendingCreationAttachmentLeases.get(sessionId) === lease) {
			pendingCreationAttachmentLeases.delete(sessionId);
		}
	};

	const releaseReconciledAttachmentLeases = async (
		sessionId: SessionId,
		state: SessionLogState
	): Promise<void> => {
		const leases = pendingAttachmentLeases.get(sessionId);
		if (leases === undefined) {
			return;
		}
		const pendingIntent = await sessionLog.readWriteIntent(sessionId);
		const committedOperationIds = new Set(
			state.entries.map(({ envelope }) => envelope.operationId)
		);
		for (const pending of leases) {
			if (
				!committedOperationIds.has(pending.operationId) &&
				pendingIntent !== undefined
			) {
				continue;
			}
			try {
				await pending.lease.release();
			} catch {
				continue;
			}
			leases.delete(pending);
		}
		if (leases.size === 0) {
			pendingAttachmentLeases.delete(sessionId);
		}
	};

	const reconcileProjectionSessionSidecars = async (
		sessionId: SessionId,
		logPath: string,
		bytes: Uint8Array,
		state: SessionLogState
	): Promise<void> => {
		await sessionLog.reconcileVisibleWriteIntent(
			sessionId,
			logPath,
			bytes,
			state,
			projection.workspaceId
		);
		await releaseReconciledAttachmentLeases(sessionId, state);
		const pendingCreationLease = pendingCreationAttachmentLeases.get(sessionId);
		if (
			pendingCreationLease !== undefined &&
			state.entries.some(
				({ envelope }) =>
					envelope.operationId === `create-${sessionId}` &&
					envelope.type === "session.created"
			)
		) {
			await releasePendingCreationAttachmentLease(
				sessionId,
				pendingCreationLease
			);
		}
	};

	const pendingAppendTimestamps = (
		state: SessionLogState,
		intent: SessionWriteIntent,
		sessionId: SessionId
	):
		| Readonly<{ createdAt?: string; envelopeTimestamp?: string }>
		| undefined => {
		const entry = state.entries.find(
			({ envelope }) => envelope.sequence === intent.sequence
		);
		if (entry === undefined) {
			return;
		}
		assertSameSessionWriteIntent(
			intent,
			{
				operationDigest: sessionLogOperationDigest(
					entry.envelope.type,
					entry.envelope.payload
				),
				operationId: entry.envelope.operationId,
				type: entry.envelope.type,
			},
			sessionId
		);
		if (intent.type !== "compaction.committed") {
			return;
		}
		const createdAt = entry.envelope.payload.createdAt;
		const envelopeTimestamp = entry.envelope.timestamp;
		if (
			!(
				isCanonicalTimestamp(createdAt) &&
				isCanonicalTimestamp(envelopeTimestamp)
			)
		) {
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Pending compaction timestamps cannot be recovered safely.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
		return { createdAt, envelopeTimestamp };
	};

	const stateForPendingAppend = async (
		sessionId: SessionId,
		intent: SessionWriteIntent
	): Promise<
		Readonly<{
			createdAt?: string;
			envelopeTimestamp?: string;
			state: SessionLogState;
		}>
	> => {
		const logPath = resolveSessionLogFilePath(
			await fs.realpath(logRoot),
			sessionId
		);
		const bytes = await Bun.file(logPath).bytes();
		try {
			const state = decodeSessionLog(sessionId, bytes);
			return {
				...pendingAppendTimestamps(state, intent, sessionId),
				state,
			};
		} catch (error) {
			if (
				!(error instanceof SessionLogError) ||
				error.code !== "session_log_truncated"
			) {
				throw error;
			}
		}
		if (bytes.byteLength < intent.expectedOffset) {
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Session log is shorter than its pending write boundary.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
		const state = decodeSessionLog(
			sessionId,
			bytes.subarray(0, intent.expectedOffset)
		);
		if (
			state.nextOffset !== intent.expectedOffset ||
			state.nextSequence !== intent.sequence
		) {
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Session log prefix does not match its pending write boundary.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
		let timestamps:
			| Readonly<{
					createdAt?: string;
					envelopeTimestamp?: string;
			  }>
			| undefined;
		const unframedBytes = new Uint8Array(bytes.byteLength + 1);
		unframedBytes.set(bytes);
		unframedBytes[bytes.byteLength] = 0x0a;
		try {
			const candidate = decodeSessionLog(sessionId, unframedBytes);
			timestamps = pendingAppendTimestamps(candidate, intent, sessionId);
		} catch (error) {
			if (
				error instanceof SessionLogError &&
				error.code === "session_operation_conflict"
			) {
				throw error;
			}
		}
		return { ...timestamps, state };
	};

	const trackIndeterminateAttachmentLease = async (
		sessionId: SessionId,
		operationId: string,
		lease: AttachmentExternalizationLease
	): Promise<void> => {
		const leases = pendingAttachmentLeases.get(sessionId) ?? new Set();
		leases.add({ operationId, lease });
		pendingAttachmentLeases.set(sessionId, leases);
		// A concurrent authoritative read may have reconciled before this result
		// was registered. Re-read once so a settled operation cannot strand a pin.
		try {
			await (await projected.open(sessionId)).atHeadState();
		} catch {
			// The retained lease remains available to a later authoritative read.
		}
	};

	const ensureReceipt = async (
		sessionId: SessionId,
		entry: SessionLogEntry
	): Promise<void> => {
		try {
			await sessionLog.ensureReceipt(sessionId, entry);
		} catch (error) {
			if (
				error instanceof SessionLogError &&
				error.code === "session_operation_conflict"
			) {
				throw error;
			}
			throw new SessionWriteOutcomeError(toReceipt(entry, "blocked"), error);
		}
	};

	const projectCommittedEntry = (
		sessionId: SessionId,
		entry: SessionLogEntry,
		state: SessionLogState,
		cursorBefore: SessionProjectionCursor | undefined
	): void => {
		try {
			projection.projectEntries(sessionId, [entry], state, cursorBefore);
		} catch (error) {
			if (
				sessionProjectionMatchesState(
					projection.getCursor(sessionId),
					state,
					projection.getMaintenanceState().generation
				)
			) {
				return;
			}
			throw new SessionWriteOutcomeError(toReceipt(entry, "blocked"), error);
		}
	};

	const persistReceiptAndProjection = async (
		sessionId: SessionId,
		entry: SessionLogEntry,
		state: SessionLogState,
		cursorBefore: SessionProjectionCursor | undefined,
		intent: SessionWriteIntent
	): Promise<void> => {
		try {
			await ensureReceipt(sessionId, entry);
			if (entry.envelope.type !== "session.deleted") {
				await sessionLog.clearWriteIntent(intent);
			}
			projectCommittedEntry(sessionId, entry, state, cursorBefore);
		} catch (error) {
			if (error instanceof SessionWriteOutcomeError) {
				throw error;
			}
			throw new SessionWriteOutcomeError(toReceipt(entry, "blocked"), error);
		}
	};

	const reconcileCommittedPendingAppend = async (
		sessionId: SessionId,
		logPath: string,
		bytes: Uint8Array,
		intent: SessionWriteIntent,
		entry: SessionLogEntry
	): Promise<SessionLogEntry> => {
		if (
			entry.envelope.sequence !== intent.sequence ||
			entry.startOffset !== intent.expectedOffset
		) {
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Committed Session entry does not match its pending write boundary.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
		await sessionLog.syncPrefix(logPath, bytes, sessionId);
		try {
			await sessionLog.ensureReceipt(sessionId, entry);
			if (intent.type !== "session.deleted") {
				await sessionLog.clearWriteIntent(intent);
			}
		} catch (error) {
			throw new SessionWriteOutcomeError(toReceipt(entry, "blocked"), error);
		}
		return entry;
	};

	const assertPendingAppendAtLogHead = (
		sessionId: SessionId,
		intent: SessionWriteIntent,
		bytes: Uint8Array,
		state: SessionLogState
	): void => {
		if (
			state.nextSequence === intent.sequence &&
			bytes.byteLength === intent.expectedOffset
		) {
			return;
		}
		throw new SessionLogError(
			"session_log_write_indeterminate",
			sessionId,
			"Session log does not match the pending write boundary.",
			{
				offset: intent.expectedOffset,
				operationId: intent.operationId,
				sequence: intent.sequence,
			}
		);
	};

	const reconcilePendingAppend = async (
		sessionId: SessionId,
		logPath: string,
		write: SessionWrite,
		intent: SessionWriteIntent
	): Promise<SessionLogEntry | undefined> => {
		assertSameSessionWriteIntent(
			intent,
			{
				operationDigest: sessionLogOperationDigest(write.type, write.payload),
				operationId: write.operationId,
				type: write.type,
			},
			sessionId
		);
		let loaded: Readonly<{ bytes: Uint8Array; state: SessionLogState }>;
		try {
			loaded = await sessionLog.read(sessionId);
		} catch (error) {
			if (
				!(error instanceof SessionLogError) ||
				error.code !== "session_log_truncated"
			) {
				throw error;
			}
			await sessionLog.quarantinePendingAppend(sessionId, logPath, intent);
			return;
		}
		const { bytes, state } = loaded;
		const previous = findOperation(state, write, sessionId);
		if (previous !== undefined) {
			return reconcileCommittedPendingAppend(
				sessionId,
				logPath,
				bytes,
				intent,
				previous
			);
		}
		assertPendingAppendAtLogHead(sessionId, intent, bytes, state);
		await sessionLog.syncPrefix(logPath, bytes, sessionId);
	};

	const committedOperation = async (
		sessionId: SessionId,
		write: SessionWrite,
		state: SessionLogState,
		intent?: SessionWriteIntent
	): Promise<CommittedLogEntry | undefined> => {
		const entry = findOperation(state, write, sessionId);
		if (entry === undefined) {
			return;
		}
		try {
			await ensureReceipt(sessionId, entry);
			if (intent !== undefined && intent.type !== "session.deleted") {
				await sessionLog.clearWriteIntent(intent);
			}
		} catch (error) {
			throw new SessionWriteOutcomeError(toReceipt(entry, "blocked"), error);
		}
		return { createdNew: false, entry, receiptBlocked: false, state };
	};

	const stateAfterProjectionCatchup = async (
		sessionId: SessionId,
		write: SessionWrite,
		pendingIntent: SessionWriteIntent | undefined
	): Promise<SessionLogState> => {
		try {
			return (await (await projected.open(sessionId)).atHeadState()).state;
		} catch (error) {
			if (
				pendingIntent !== undefined ||
				!(
					isCommittedProjectionBlocked(error) ||
					(error instanceof SessionLogError &&
						error.code === "session_projection_blocked")
				)
			) {
				throw error;
			}
			let state: SessionLogState;
			try {
				({ state } = await sessionLog.read(sessionId));
			} catch {
				throw error;
			}
			const committed = await committedOperation(sessionId, write, state);
			if (committed !== undefined) {
				throw new SessionWriteOutcomeError(
					toReceipt(committed.entry, "blocked"),
					error
				);
			}
			// JSONL is authoritative; a blocked read projection must not discard a
			// separate completed side effect that still needs its durable checkpoint.
			return state;
		}
	};

	const projectRecoveredOperation = async (
		sessionId: SessionId,
		entry: SessionLogEntry
	): Promise<CommittedLogEntry> => {
		if (entry.envelope.type === "session.deleted") {
			const { state } = await sessionLog.read(sessionId);
			const matchingEntry = state.entries.find(
				({ envelope }) => envelope.entryHash === entry.envelope.entryHash
			);
			if (matchingEntry === undefined) {
				throw new SessionLogError(
					"session_log_corrupt",
					sessionId,
					"Recovered Session deletion no longer matches its authoritative log."
				);
			}
			return {
				createdNew: false,
				entry: matchingEntry,
				receiptBlocked: false,
				state,
			};
		}
		try {
			return {
				createdNew: false,
				entry,
				receiptBlocked: false,
				state: (await (await projected.open(sessionId)).atHeadState()).state,
			};
		} catch (error) {
			throw new SessionWriteOutcomeError(toReceipt(entry, "blocked"), error);
		}
	};

	const appendNewOperation = async (
		sessionId: SessionId,
		logPath: string,
		write: SessionWrite,
		bytes: Uint8Array,
		state: SessionLogState,
		cursorBefore: SessionProjectionCursor | undefined,
		pendingIntent: SessionWriteIntent | undefined,
		project = true
	): Promise<CommittedLogEntry> => {
		const payloadTimestamp = Reflect.get(write.payload, "createdAt");
		const timestamp =
			pendingIntent?.timestamp ??
			write.envelopeTimestamp ??
			(isCanonicalTimestamp(payloadTimestamp)
				? payloadTimestamp
				: new Date().toISOString());
		const intent =
			pendingIntent === undefined
				? {
						expectedOffset: bytes.byteLength,
						operationDigest: sessionLogOperationDigest(
							write.type,
							write.payload
						),
						operationId: write.operationId,
						sequence: state.nextSequence,
						sessionId,
						timestamp,
						type: write.type,
						...omitUndefined({
							historyReferences: sessionHistoryReferencesForWrite(write),
						}),
					}
				: {
						...pendingIntent,
						timestamp,
						...omitUndefined({
							historyReferences:
								sessionHistoryReferencesForWrite(write) ??
								pendingIntent.historyReferences,
						}),
					};
		if (
			intent.expectedOffset !== bytes.byteLength ||
			intent.sequence !== state.nextSequence
		) {
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Session log head does not match its pending write marker.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
		const envelope = createSessionLogEvent({
			operationId: write.operationId,
			payload: write.payload,
			previousHash: state.lastHash,
			sequence: state.nextSequence,
			sessionId,
			timestamp: intent.timestamp,
			type: write.type,
		});
		if (pendingIntent?.timestamp === undefined) {
			await sessionLog.writeIntent(intent);
		}
		await sessionLog.appendBytes(
			sessionId,
			logPath,
			encodeSessionLogLine(envelope),
			intent
		);
		const verified = await sessionLog.verifyAppended(
			sessionId,
			logPath,
			envelope,
			intent
		);
		if (project) {
			await persistReceiptAndProjection(
				sessionId,
				verified.entry,
				verified.state,
				cursorBefore,
				intent
			);
		} else {
			await ensureReceipt(sessionId, verified.entry);
			if (intent.type !== "session.deleted") {
				await sessionLog.clearWriteIntent(intent);
			}
		}
		return {
			createdNew: false,
			entry: verified.entry,
			receiptBlocked: false,
			state: verified.state,
		};
	};

	const appendResetDeletion = async (
		sessionId: SessionId
	): Promise<Readonly<{ logId: string; receipt: SessionDeletionReceipt }>> => {
		const operationId = sessionDeletionOperationId(sessionId);
		const write: SessionWrite = {
			operationId,
			payload: {},
			type: "session.deleted",
		};
		return sessionLog.runSerial(sessionId, async () => {
			const logPath = resolveSessionLogFilePath(
				await fs.realpath(logRoot),
				sessionId
			);
			const pendingIntent = await sessionLog.readWriteIntent(sessionId);
			if (pendingIntent !== undefined) {
				const recovered = await reconcilePendingAppend(
					sessionId,
					logPath,
					write,
					pendingIntent
				);
				if (recovered !== undefined) {
					const { state } = await sessionLog.read(sessionId);
					return {
						logId: state.logId,
						receipt: deletionReceiptFromEntry(recovered),
					};
				}
			}
			const { bytes, state } = await sessionLog.read(sessionId);
			const previous = findOperation(state, write, sessionId);
			if (previous !== undefined) {
				await ensureReceipt(sessionId, previous);
				return {
					logId: state.logId,
					receipt: deletionReceiptFromEntry(previous),
				};
			}
			const appended = await appendNewOperation(
				sessionId,
				logPath,
				write,
				bytes,
				state,
				undefined,
				pendingIntent,
				false
			);
			return {
				logId: appended.state.logId,
				receipt: deletionReceiptFromEntry(appended.entry),
			};
		});
	};

	const activeHistoryLeafFromState = (
		state: SessionLogState
	): SessionHistoryEntryId | null =>
		state.entries.reduce<SessionHistoryEntryId | null>(
			(activeLeafId, { envelope }) =>
				envelope.type === "session.created" ||
				envelope.type === "session.history-navigated" ||
				isSessionHistoryEntryEventType(envelope.type)
					? sessionHistoryEntryIdOrNullFromPayload(
							envelope.payload.activeLeafId
						)
					: activeLeafId,
			null
		);

	const historyEntryExists = (
		state: SessionLogState,
		targetEntryId: SessionHistoryEntryId | null
	): boolean => {
		if (targetEntryId === null) {
			return true;
		}
		const parents = new Map<
			SessionHistoryEntryId,
			SessionHistoryEntryId | null
		>();
		for (const { envelope } of state.entries) {
			if (
				envelope.type === "session.created" &&
				typeof envelope.payload.initialHistoryEntryId === "string"
			) {
				parents.set(
					sessionHistoryEntryIdFromPayload(
						envelope.payload.initialHistoryEntryId
					),
					null
				);
			} else if (isSessionHistoryEntryEventType(envelope.type)) {
				parents.set(
					sessionHistoryEntryIdFromPayload(envelope.payload.historyEntryId),
					sessionHistoryEntryIdOrNullFromPayload(envelope.payload.parentEntryId)
				);
			}
		}
		return parents.has(targetEntryId);
	};

	const withSessionHistoryReferences = (
		sessionId: SessionId,
		state: SessionLogState,
		write: SessionWrite
	): SessionWrite => {
		if (!isSessionHistoryWrite(write)) {
			return write;
		}
		const previous = state.entries.find(
			({ envelope }) => envelope.operationId === write.operationId
		);
		if (previous?.envelope.type === write.type) {
			return {
				...write,
				payload: {
					...write.payload,
					activeLeafId: previous.envelope.payload.activeLeafId,
					historyEntryId: previous.envelope.payload.historyEntryId,
					parentEntryId: previous.envelope.payload.parentEntryId,
				},
			};
		}
		const activeLeafId = activeHistoryLeafFromState(state);
		const historyEntryId =
			write.type === "record.committed"
				? sessionHistoryEntryIdForRecord(
						sessionId,
						(write.payload.record as SessionRecord).id
					)
				: sessionHistoryEntryIdForOperation(sessionId, write.operationId);
		return {
			...write,
			payload: {
				...write.payload,
				activeLeafId: historyEntryId,
				historyEntryId,
				parentEntryId: activeLeafId,
			},
		};
	};

	const readLogForHistoryWrite = async (
		sessionId: SessionId
	): Promise<SessionLogState> => (await sessionLog.read(sessionId)).state;

	const prepareSessionHistoryNavigationWrite = (
		sessionId: SessionId,
		state: SessionLogState,
		write: SessionWrite
	): SessionWrite => {
		if (write.type !== "session.history-navigated") {
			return write;
		}
		const previous = state.entries.find(
			({ envelope }) => envelope.operationId === write.operationId
		);
		if (
			previous?.envelope.type === write.type &&
			previous.envelope.payload.activeLeafId === write.payload.activeLeafId
		) {
			return {
				...write,
				payload: {
					...write.payload,
					previousActiveLeafId: previous.envelope.payload.previousActiveLeafId,
				},
			};
		}
		const activeLeafId = activeHistoryLeafFromState(state);
		const targetEntryId = write.payload.activeLeafId;
		let parsedTargetEntryId: SessionHistoryEntryId | null | undefined;
		if (targetEntryId === null) {
			parsedTargetEntryId = null;
		} else if (
			typeof targetEntryId === "string" &&
			isValidSessionHistoryEntryId(targetEntryId)
		) {
			parsedTargetEntryId = targetEntryId;
		} else {
			parsedTargetEntryId = undefined;
		}
		if (
			write.payload.previousActiveLeafId !== activeLeafId ||
			parsedTargetEntryId === undefined ||
			!historyEntryExists(state, parsedTargetEntryId)
		) {
			throw new SessionLogError(
				"session_operation_conflict",
				sessionId,
				"Navigation target must be an existing history entry or the root.",
				{ operationId: write.operationId }
			);
		}
		return write;
	};

	// Check against the log snapshot that will also determine the appended parent.
	const assertExpectedPluginHistoryGeneration = (
		sessionId: SessionId,
		state: SessionLogState,
		operationId: string,
		expected: ExpectedPluginHistoryGeneration | undefined
	): void => {
		if (expected === undefined) {
			return;
		}
		const historyTree = buildSessionHistoryTreeEntries(
			state,
			sessionId,
			state.nextSequence - 1
		);
		if (historyTree.historyGeneration !== expected.generation) {
			throw new SessionLogError(
				"session_operation_conflict",
				sessionId,
				expected.message,
				{ operationId }
			);
		}
	};
	const recordWriteWithHistory = async (
		sessionId: SessionId,
		write: SessionWrite,
		pendingIntent: SessionWriteIntent | undefined,
		expectedGeneration?: ExpectedPluginHistoryGeneration
	): Promise<SessionWrite> => {
		if (
			!isSessionHistoryWrite(write) &&
			write.type !== "session.history-navigated"
		) {
			return write;
		}
		if (pendingIntent !== undefined) {
			if (
				pendingIntent.operationId !== write.operationId ||
				pendingIntent.type !== write.type ||
				write.type === "session.history-navigated"
			) {
				return write;
			}
			if (pendingIntent.historyReferences !== undefined) {
				return {
					...write,
					payload: { ...write.payload, ...pendingIntent.historyReferences },
				};
			}
			const state = (await stateForPendingAppend(sessionId, pendingIntent))
				.state;
			assertExpectedPluginHistoryGeneration(
				sessionId,
				state,
				write.operationId,
				expectedGeneration
			);
			return withSessionHistoryReferences(sessionId, state, write);
		}
		const state = await readLogForHistoryWrite(sessionId);
		assertExpectedPluginHistoryGeneration(
			sessionId,
			state,
			write.operationId,
			expectedGeneration
		);
		if (write.type === "session.history-navigated") {
			return prepareSessionHistoryNavigationWrite(sessionId, state, write);
		}
		return withSessionHistoryReferences(sessionId, state, write);
	};

	const append = async (
		sessionId: SessionId,
		write: SessionWrite,
		expectedGeneration?: ExpectedPluginHistoryGeneration
	): Promise<CommittedLogEntry> =>
		sessionLog.runSerial(sessionId, async () => {
			const logPath = resolveSessionLogFilePath(
				await fs.realpath(logRoot),
				sessionId
			);
			const pendingIntent = await sessionLog.readWriteIntent(sessionId);
			const preparedWrite = await recordWriteWithHistory(
				sessionId,
				write,
				pendingIntent,
				expectedGeneration
			);
			if (pendingIntent !== undefined) {
				const recovered = await reconcilePendingAppend(
					sessionId,
					logPath,
					preparedWrite,
					pendingIntent
				);
				if (recovered !== undefined) {
					return projectRecoveredOperation(sessionId, recovered);
				}
			}

			const stateBefore = await stateAfterProjectionCatchup(
				sessionId,
				preparedWrite,
				pendingIntent
			);
			const cursorBefore = projection.getCursor(sessionId);
			const { bytes, state } = await sessionLog.read(sessionId);
			if (state.lastHash !== stateBefore.lastHash) {
				throw new SessionLogError(
					"session_log_corrupt",
					sessionId,
					"Session log changed after projection catch-up."
				);
			}
			const previous = await committedOperation(
				sessionId,
				preparedWrite,
				state,
				pendingIntent
			);
			if (previous !== undefined) {
				return previous;
			}
			assertExpectedPluginHistoryGeneration(
				sessionId,
				state,
				write.operationId,
				expectedGeneration
			);
			return appendNewOperation(
				sessionId,
				logPath,
				preparedWrite,
				bytes,
				state,
				cursorBefore,
				pendingIntent
			);
		});

	const withTemporaryWriter = async <Result>(
		sessionId: SessionId,
		operation: () => Promise<Result>,
		onWriterReleaseFailure?: (error: unknown) => Error,
		reuseHeldWriter = true,
		onOperationEnqueued?: () => void
	): Promise<Result> => {
		const key = await lockKey(logRoot, sessionId);
		const queuedOperation = sessionLog.runWriter(sessionId, async () => {
			const writer =
				reuseHeldWriter && heldWriterKeys.has(key)
					? undefined
					: await acquireSessionWriterLock(logRoot, sessionId);
			const releaseWriter = async (): Promise<void> => {
				try {
					await writer?.release();
				} catch (error) {
					if (onWriterReleaseFailure !== undefined) {
						throw onWriterReleaseFailure(error);
					}
					throw error;
				}
			};
			let result: Result;
			try {
				result = await operation();
			} catch (error) {
				await releaseWriter();
				throw error;
			}
			await releaseWriter();
			return result;
		});
		// queue.run stores the key's tail synchronously before returning.
		onOperationEnqueued?.();
		return queuedOperation;
	};

	const acquireWriter = async (
		sessionId: SessionId,
		options?: SessionWriterLockOptions
	): Promise<SessionWriterLock> => {
		await projected.open(sessionId);
		const writer = await acquireSessionWriterLock(logRoot, sessionId, options);
		const key = await lockKey(logRoot, sessionId);
		heldWriterKeys.add(key);
		let released = false;
		return {
			release: async () => {
				if (released) {
					return;
				}
				released = true;
				heldWriterKeys.delete(key);
				await writer.release();
			},
		};
	};

	const readSessionBundleExportSnapshot = async (
		sessionId: SessionId,
		scope: SessionBundleExportScope,
		signal?: AbortSignal
	) => {
		throwIfAborted(signal, "Session bundle export was cancelled.");
		await assertSessionWritable(sessionId);
		const pendingIntent = await sessionLog.readWriteIntent(sessionId);
		if (pendingIntent !== undefined) {
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Session export is blocked until the indeterminate write is reconciled.",
				{
					offset: pendingIntent.expectedOffset,
					operationId: pendingIntent.operationId,
					sequence: pendingIntent.sequence,
				}
			);
		}
		const canonicalRoot = await fs.realpath(logRoot);
		const logPath = resolveSessionLogFilePath(canonicalRoot, sessionId);
		const projectedRead = await (await projected.open(sessionId))
			.atHeadState()
			.catch((error: unknown) => {
				if (isCode(error, "ENOENT")) {
					throw new SessionLogError(
						"session_not_found",
						sessionId,
						"Session not found.",
						{ cause: error }
					);
				}
				throw error;
			});
		const { bytes, state } = projectedRead;
		const checked = validateSessionBundleLog(sessionId, bytes, "source");
		await syncAndVerifyLogPrefix(
			logPath,
			bytes,
			sessionId,
			fileIo,
			state.nextSequence - 1
		);
		throwIfAborted(signal, "Session bundle export was cancelled.");
		const currentBytes = await Bun.file(logPath).bytes();
		const changedOffset = firstDifferentByteOffset(bytes, currentBytes);
		if (changedOffset !== undefined) {
			throw new SessionLogError(
				"session_log_corrupt",
				sessionId,
				"Session log changed while its export cut was being synced.",
				{ offset: changedOffset, sequence: state.nextSequence - 1 }
			);
		}
		const branchLog =
			scope === "branch" ? deriveBranchLog(sessionId, state) : undefined;
		const exportSessionId = branchLog?.sessionId ?? sessionId;
		const exportBytes = branchLog?.logBytes ?? bytes;
		const exportChecked =
			branchLog === undefined
				? checked
				: validateSessionBundleLog(exportSessionId, exportBytes, "source");
		const exportState = exportChecked.state;
		const exportAttachments = exportChecked.attachments;
		return {
			attachments: exportAttachments,
			cut: {
				hash: exportState.lastHash,
				sequence: exportState.nextSequence - 1,
			},
			scope,
			...omitUndefined({
				resolveAttachment: attachmentStore.resolve,
				source: branchLog?.source,
			}),
			logBytes: exportBytes,
			logId: exportState.logId,
			sessionId: exportSessionId,
		};
	};

	const withSessionBundleExport = async <Result>(
		sessionId: SessionId,
		operation: (source: PreparedSessionBundleExport) => Promise<Result>,
		options: Readonly<{
			existingHostWriter: boolean;
			scope: SessionBundleExportScope;
			signal?: AbortSignal;
		}>
	): Promise<Result> =>
		withTemporaryWriter(
			sessionId,
			async () => {
				throwIfAborted(options.signal, "Session bundle export was cancelled.");
				const source = await readSessionBundleExportSnapshot(
					sessionId,
					options.scope,
					options.signal
				);
				const attachmentIds = [
					...new Set(
						source.attachments.map(({ attachmentId }) => attachmentId)
					),
				];
				let retainedAttachmentIds: string[] = [];
				const releasePins = async (): Promise<void> => {
					if (retainedAttachmentIds.length === 0) {
						return;
					}
					let firstError: unknown;
					for (const attachmentId of retainedAttachmentIds) {
						try {
							await attachmentStore.release([attachmentId]);
						} catch (error) {
							firstError ??= error;
						}
					}
					if (firstError !== undefined) {
						throw firstError;
					}
				};
				if (attachmentIds.length > 0) {
					await attachmentStore.retain(attachmentIds);
					retainedAttachmentIds = attachmentIds;
				}
				const outcome = await (async () => {
					throwIfAborted(
						options.signal,
						"Session bundle export was cancelled."
					);
					return await operation(source);
				})().then(
					(value) => ({ kind: "success" as const, value }),
					(error: unknown) => ({ kind: "failure" as const, error })
				);
				try {
					await releasePins();
				} catch (error) {
					throw new SessionBundleExportCleanupError(error);
				}
				if (outcome.kind === "failure") {
					throw outcome.error;
				}
				return outcome.value;
			},
			(error) => new SessionBundleExportCleanupError(error),
			options.existingHostWriter
		);

	const sessionBundleImportIdentity = (
		prepared: PreparedSessionBundleImport
	): string =>
		digestBytes(
			new TextEncoder().encode(
				encodeCanonicalSessionJson({
					attachments: prepared.bundle.manifest.attachments
						.map(({ attachmentId, byteLength, sha256 }) => ({
							attachmentId,
							byteLength,
							sha256,
						}))
						.sort((left, right) =>
							left.attachmentId.localeCompare(right.attachmentId)
						),
					cut: prepared.bundle.cut,
					logId: prepared.bundle.session.logId,
					logSha256: prepared.bundle.manifest.sessionFile.sha256,
					sessionId: prepared.bundle.session.id,
				})
			)
		);

	const inspectSessionBundleImportTarget = async (
		sessionId: SessionId
	): Promise<
		| Readonly<{
				bytes: Uint8Array;
				state: SessionLogState;
				targetPath: string;
		  }>
		| undefined
	> => {
		const root = await fs.realpath(logRoot);
		const targetPath = resolveSessionLogFilePath(root, sessionId);
		try {
			const logInfo = await fs.lstat(targetPath);
			if (!logInfo.isFile() || logInfo.isSymbolicLink()) {
				throw new SessionBundleImportConflictError(
					"The target Session log is not a regular file."
				);
			}
			const existing = await readLog(targetPath, sessionId);
			return { ...existing, targetPath };
		} catch (error) {
			if (isCode(error, "ENOENT")) {
				return;
			}
			throw error;
		}
	};

	const assertImportedBundleAttachmentsAvailable = async (
		prepared: PreparedSessionBundleImport,
		signal?: AbortSignal
	): Promise<void> => {
		if (prepared.attachments.length === 0) {
			return;
		}
		const checkedIds = new Set<string>();
		for (const reference of prepared.attachments) {
			if (checkedIds.has(reference.attachmentId)) {
				continue;
			}
			checkedIds.add(reference.attachmentId);
			const result = await attachmentStore.resolve(reference, signal);
			if (result.availability !== "available") {
				throw new SessionBundleImportConflictError(
					`Existing Session attachment ${reference.attachmentId} is missing or corrupt.`
				);
			}
		}
	};

	type SessionBundleImportTarget = Readonly<{
		bytes: Uint8Array;
		state: SessionLogState;
		targetPath: string;
	}>;
	type SessionImportPublicationState = { logPublished: boolean };

	const assertSessionImportMarkerMatchesBundle = (
		marker: SessionImportActivationMarker,
		prepared: PreparedSessionBundleImport,
		identity: string
	): void => {
		if (
			marker.bundleIdentity !== identity ||
			marker.logId !== prepared.bundle.session.logId ||
			marker.cutHash !== prepared.bundle.cut.hash ||
			marker.cutSequence !== prepared.bundle.cut.sequence ||
			marker.workspaceId !== projection.workspaceId
		) {
			throw new SessionBundleImportConflictError(
				"A durable Session import activation marker conflicts with this bundle or workspace."
			);
		}
	};

	const assertSessionImportTargetMatchesBundle = (
		target: SessionBundleImportTarget,
		prepared: PreparedSessionBundleImport,
		identity: string
	): void => {
		const cutEntry = target.state.entries.find(
			({ envelope }) => envelope.sequence === prepared.bundle.cut.sequence
		);
		const hasImportedLogPrefix =
			target.bytes.byteLength >= prepared.logBytes.byteLength &&
			equalBytes(
				target.bytes.subarray(0, prepared.logBytes.byteLength),
				prepared.logBytes
			);
		if (
			!hasImportedLogPrefix ||
			target.state.logId !== prepared.bundle.session.logId ||
			cutEntry?.envelope.entryHash !== prepared.bundle.cut.hash
		) {
			throw new SessionBundleImportConflictError(
				"The target Session ID has different authoritative log content."
			);
		}
		if (target.bytes.byteLength === prepared.logBytes.byteLength) {
			return;
		}
		const hasMatchingActivation = target.state.entries.some(
			({ envelope }) =>
				envelope.type === "session.activation-confirmed" &&
				envelope.sequence > prepared.bundle.cut.sequence &&
				envelope.payload.bundleIdentity === identity
		);
		if (!hasMatchingActivation) {
			throw new SessionBundleImportConflictError(
				"The target Session ID has an unrelated extension after the imported log."
			);
		}
	};

	const assertSessionImportTargetAvailable = async (
		sessionId: SessionId
	): Promise<void> => {
		if ((await sessionLog.readDeletedMarker(sessionId)) !== undefined) {
			throw new SessionBundleImportConflictError(
				"A deleted Session ID cannot be reimported."
			);
		}
		if (projection.isBoundToAnotherWorkspace(sessionId)) {
			throw new SessionBundleImportConflictError(
				"The Session ID is already bound to another local workspace."
			);
		}
	};

	const recoverExistingSessionImportUnderGate = async (
		prepared: PreparedSessionBundleImport,
		identity: string
	): Promise<SessionBundleImportResult> => {
		const sessionId = prepared.bundle.session.id;
		await assertSessionImportTargetAvailable(sessionId);
		const marker = await readSessionImportActivationMarker(logRoot, sessionId);
		if (marker !== undefined) {
			assertSessionImportMarkerMatchesBundle(marker, prepared, identity);
		}
		if (marker === undefined) {
			throw new SessionBundleImportConflictError(
				"The existing Session is not covered by a durable import activation marker."
			);
		}
		const target = await inspectSessionBundleImportTarget(sessionId);
		if (target === undefined) {
			throw new SessionBundleImportConflictError(
				"The target Session disappeared while its import was being recovered."
			);
		}
		assertSessionImportTargetMatchesBundle(target, prepared, identity);
		projection.bindSessionToWorkspace(sessionId);
		await (await projected.open(sessionId)).atHead();
		return { activationPending: true, sessionId, status: "unchanged" };
	};

	const recoverExistingSessionImport = async (
		prepared: PreparedSessionBundleImport,
		options: Readonly<{ signal?: AbortSignal }>,
		identity: string
	): Promise<SessionBundleImportResult | undefined> => {
		const sessionId = prepared.bundle.session.id;
		await assertSessionImportTargetAvailable(sessionId);
		const marker = await readSessionImportActivationMarker(logRoot, sessionId);
		if (marker !== undefined) {
			assertSessionImportMarkerMatchesBundle(marker, prepared, identity);
		}
		const target = await inspectSessionBundleImportTarget(sessionId);
		if (target === undefined) {
			return;
		}
		assertSessionImportTargetMatchesBundle(target, prepared, identity);
		await assertImportedBundleAttachmentsAvailable(prepared, options.signal);
		if (projection.isBoundToWorkspace(sessionId)) {
			await (await projected.open(sessionId)).atHead();
			return {
				activationPending: marker !== undefined,
				sessionId,
				status: "unchanged",
			};
		}
		if (marker === undefined) {
			throw new SessionBundleImportConflictError(
				"An existing Session without a local import marker cannot be rebound."
			);
		}
		return await withTemporaryWriter(
			sessionId,
			async () =>
				await withSessionCatalogLifecycleGate(
					logRoot,
					async () =>
						await recoverExistingSessionImportUnderGate(prepared, identity)
				),
			undefined,
			false
		);
	};

	const ingestSessionBundleAttachments = async (
		prepared: PreparedSessionBundleImport,
		options: Readonly<{ signal?: AbortSignal }>
	): Promise<AttachmentIngestLease[]> => {
		const attachmentEntries = new Map(
			prepared.bundle.manifest.attachments.map((attachment) => [
				attachment.attachmentId,
				attachment,
			])
		);
		const leases: AttachmentIngestLease[] = [];
		const ingestedIds = new Set<string>();
		try {
			for (const reference of prepared.attachments) {
				throwIfAborted(options.signal, "Session bundle import was cancelled.");
				if (ingestedIds.has(reference.attachmentId)) {
					continue;
				}
				ingestedIds.add(reference.attachmentId);
				const entry = attachmentEntries.get(reference.attachmentId);
				if (entry === undefined) {
					throw new SessionBundleValidationError(
						"Session bundle is missing a referenced attachment."
					);
				}
				const bytes = await prepared.readAttachment(reference.attachmentId);
				const lease = await attachmentStore.ingest(
					{
						bytes,
						filename: entry.filename,
						mediaType: entry.mediaType,
					},
					options.signal
				);
				leases.push(lease);
				if (
					lease.reference.attachmentId !== reference.attachmentId ||
					lease.reference.byteLength !== reference.byteLength ||
					lease.reference.filename !== reference.filename ||
					lease.reference.height !== reference.height ||
					lease.reference.mediaType !== reference.mediaType ||
					lease.reference.width !== reference.width
				) {
					throw new SessionBundleValidationError(
						`Imported attachment ${reference.attachmentId} does not match its log reference.`
					);
				}
			}
		} catch (error) {
			await Promise.allSettled(
				leases.map(async (lease) => await lease.release())
			);
			throw error;
		}
		return leases;
	};

	const publishStagedSessionImportLog = async (
		prepared: PreparedSessionBundleImport,
		options: Readonly<{ fileSystem?: SessionBundleImportFileSystem }>,
		staged: StagedSessionLog,
		publication: SessionImportPublicationState
	): Promise<void> => {
		const sessionId = prepared.bundle.session.id;
		const targetPath = resolveSessionLogFilePath(
			await fs.realpath(logRoot),
			sessionId
		);
		await options.fileSystem?.beforePublish?.(staged.filePath, targetPath);
		try {
			await sessionLog.publishStaged(staged, targetPath, () => {
				publication.logPublished = true;
			});
		} catch (error) {
			if (isCode(error, "EEXIST")) {
				throw new SessionBundleImportConflictError(
					"The target Session ID was published concurrently."
				);
			}
			throw error;
		}
		try {
			await options.fileSystem?.afterPublish?.(targetPath);
			await (await projected.open(sessionId)).atHead();
		} catch (error) {
			throw new SessionBundleImportIndeterminateError(
				"Session bundle log was published, but import recovery or projection did not complete.",
				{ cause: error }
			);
		}
	};

	const publishSessionImportUnderGate = async (
		prepared: PreparedSessionBundleImport,
		options: Readonly<{
			fileSystem?: SessionBundleImportFileSystem;
			signal?: AbortSignal;
		}>,
		staged: StagedSessionLog,
		identity: string,
		publication: SessionImportPublicationState
	): Promise<SessionBundleImportResult> => {
		throwIfAborted(options.signal, "Session bundle import was cancelled.");
		const sessionId = prepared.bundle.session.id;
		await assertSessionImportTargetAvailable(sessionId);
		const marker = await readSessionImportActivationMarker(logRoot, sessionId);
		if (marker !== undefined) {
			assertSessionImportMarkerMatchesBundle(marker, prepared, identity);
		}
		const current = await inspectSessionBundleImportTarget(sessionId);
		if (current !== undefined) {
			assertSessionImportTargetMatchesBundle(current, prepared, identity);
			if (marker === undefined) {
				if (!projection.isBoundToWorkspace(sessionId)) {
					throw new SessionBundleImportConflictError(
						"An existing Session without an import marker cannot be rebound."
					);
				}
				await assertImportedBundleAttachmentsAvailable(
					prepared,
					options.signal
				);
				await (await projected.open(sessionId)).atHead();
				return { activationPending: false, sessionId, status: "unchanged" };
			}
			projection.bindSessionToWorkspace(sessionId);
			await (await projected.open(sessionId)).atHead();
			return { activationPending: true, sessionId, status: "unchanged" };
		}
		projection.bindSessionToWorkspace(sessionId);
		if (marker === undefined) {
			await writeSessionImportActivationMarker(
				logRoot,
				{
					activationOperationId: `import-activate-${randomUUIDv7()}`,
					bundleIdentity: identity,
					cutHash: prepared.bundle.cut.hash,
					cutSequence: prepared.bundle.cut.sequence,
					logId: prepared.bundle.session.logId,
					sessionId,
					version: 1,
					workspaceId: projection.workspaceId,
				},
				fileIo
			);
		}
		await options.fileSystem?.afterActivationMarker?.();
		throwIfAborted(options.signal, "Session bundle import was cancelled.");
		await publishStagedSessionImportLog(prepared, options, staged, publication);
		return { activationPending: true, sessionId, status: "imported" };
	};

	const publishStagedSessionImport = async (
		prepared: PreparedSessionBundleImport,
		options: Readonly<{
			fileSystem?: SessionBundleImportFileSystem;
			signal?: AbortSignal;
		}>,
		staged: StagedSessionLog,
		identity: string,
		publication: SessionImportPublicationState
	): Promise<SessionBundleImportResult> => {
		const sessionId = prepared.bundle.session.id;
		return await withTemporaryWriter(
			sessionId,
			async () =>
				await withSessionCatalogLifecycleGate(
					logRoot,
					async () =>
						await publishSessionImportUnderGate(
							prepared,
							options,
							staged,
							identity,
							publication
						)
				),
			undefined,
			false
		);
	};

	const releaseSessionImportResources = async (
		leases: readonly AttachmentIngestLease[],
		staged: StagedSessionLog | undefined,
		publication: SessionImportPublicationState
	): Promise<unknown | undefined> => {
		let cleanupFailure: unknown;
		for (const lease of leases) {
			try {
				await lease.release();
			} catch (error) {
				cleanupFailure ??= error;
			}
		}
		if (staged !== undefined && !publication.logPublished) {
			try {
				await fs.rm(staged.filePath, { force: true });
				await syncDirectoryAfterDurablePublication(staged.root, fileIo);
			} catch (error) {
				cleanupFailure ??= error;
			}
		}
		return cleanupFailure;
	};

	const importNewSessionBundle = async (
		prepared: PreparedSessionBundleImport,
		options: Readonly<{
			fileSystem?: SessionBundleImportFileSystem;
			signal?: AbortSignal;
		}>,
		identity: string
	): Promise<SessionBundleImportResult> => {
		const leases = await ingestSessionBundleAttachments(prepared, options);
		const publication: SessionImportPublicationState = { logPublished: false };
		let staged: StagedSessionLog | undefined;
		let result: SessionBundleImportResult | undefined;
		let failure: unknown;
		try {
			await options.fileSystem?.afterAttachmentsStaged?.();
			throwIfAborted(options.signal, "Session bundle import was cancelled.");
			staged = await stageSessionLog(
				await fs.realpath(logRoot),
				prepared.bundle.session.id,
				`import-${randomUUIDv7()}`,
				prepared.logBytes,
				fileIo
			);
			result = await publishStagedSessionImport(
				prepared,
				options,
				staged,
				identity,
				publication
			);
		} catch (error) {
			failure = error;
		}
		const cleanupFailure = await releaseSessionImportResources(
			leases,
			staged,
			publication
		);
		if (cleanupFailure !== undefined) {
			failure = publication.logPublished
				? new SessionBundleImportIndeterminateError(
						"Session bundle was published, but import cleanup did not complete.",
						{ cause: cleanupFailure }
					)
				: (failure ?? cleanupFailure);
		}
		if (
			failure !== undefined &&
			publication.logPublished &&
			!(failure instanceof SessionBundleImportIndeterminateError)
		) {
			failure = new SessionBundleImportIndeterminateError(
				"Session bundle was published, but its import receipt could not be confirmed.",
				{ cause: failure }
			);
		}
		if (failure !== undefined) {
			throw failure;
		}
		if (result === undefined) {
			throw new Error("Session bundle import completed without a receipt.");
		}
		return result;
	};

	const importSessionBundle = async (
		bundlePath: string,
		options: Readonly<{
			fileSystem?: SessionBundleImportFileSystem;
			signal?: AbortSignal;
		}>
	): Promise<SessionBundleImportResult> => {
		throwIfAborted(options.signal, "Session bundle import was cancelled.");
		const prepared = await prepareSessionBundleImport(bundlePath);
		throwIfAborted(options.signal, "Session bundle import was cancelled.");
		const identity = sessionBundleImportIdentity(prepared);
		await ensureDirectoryDurable(logRoot);
		const existing = await recoverExistingSessionImport(
			prepared,
			options,
			identity
		);
		if (existing !== undefined) {
			return existing;
		}
		return await importNewSessionBundle(prepared, options, identity);
	};

	const commitWrite = async (
		sessionId: SessionId,
		write: SessionWrite
	): Promise<SessionWriteOutcome> => {
		try {
			const committed = await append(sessionId, write);
			return toReceipt(committed.entry, "ready");
		} catch (error) {
			return sessionWriteOutcomeFromError(write.operationId, error);
		}
	};

	const isSessionImportActivationPending = async (
		sessionId: SessionId
	): Promise<boolean> =>
		(await readSessionImportActivationMarker(logRoot, sessionId)) !== undefined;

	const isSessionImported = async (sessionId: SessionId): Promise<boolean> =>
		(await isSessionImportActivationPending(sessionId)) ||
		projection.isSessionImportActivationConfirmed(sessionId);

	const confirmSessionImportActivation = async (
		sessionId: SessionId
	): Promise<void> =>
		withTemporaryWriter(
			sessionId,
			async () => {
				await checkDeletedMarker(sessionId);
				const marker = await readSessionImportActivationMarker(
					logRoot,
					sessionId
				);
				if (marker === undefined) {
					return;
				}
				if (
					marker.workspaceId !== projection.workspaceId ||
					!projection.isBoundToWorkspace(sessionId)
				) {
					throw new SessionBundleImportConflictError(
						"Imported Session is not bound to this local workspace."
					);
				}
				await (await projected.open(sessionId)).atHead();
				const { state } = await sessionLog.read(sessionId);
				const importedCut = state.entries.find(
					({ envelope }) => envelope.sequence === marker.cutSequence
				);
				if (
					state.logId !== marker.logId ||
					importedCut?.envelope.entryHash !== marker.cutHash
				) {
					throw new SessionBundleImportConflictError(
						"Imported Session log no longer matches its durable activation marker."
					);
				}
				const previousActivation = state.entries.find(
					({ envelope }) =>
						envelope.operationId === marker.activationOperationId
				);
				if (previousActivation === undefined) {
					const outcome = await commitWrite(sessionId, {
						operationId: marker.activationOperationId,
						payload: { bundleIdentity: marker.bundleIdentity },
						type: "session.activation-confirmed",
					});
					requireSessionWriteReady(outcome);
				} else if (
					previousActivation.envelope.type !== "session.activation-confirmed" ||
					previousActivation.envelope.sequence <= marker.cutSequence ||
					previousActivation.envelope.payload.bundleIdentity !==
						marker.bundleIdentity
				) {
					throw new SessionBundleImportConflictError(
						"Imported Session activation operation conflicts with its historical log."
					);
				}
				await (await projected.open(sessionId)).atHead();
				await removeSessionImportActivationMarker(logRoot, sessionId, fileIo);
			},
			undefined,
			true
		);

	const projectCreation = (created: CommittedLogEntry): SessionWriteOutcome => {
		if (created.receiptBlocked) {
			return toReceipt(created.entry, "blocked");
		}
		const sessionId = created.entry.envelope.sessionId;
		try {
			const generation = projection.getMaintenanceState().generation;
			const cursor = projection.getCursor(sessionId);
			if (sessionProjectionMatchesState(cursor, created.state, generation)) {
				return toReceipt(created.entry, "ready");
			}
			const replace = cursor === undefined || cursor.generation !== generation;
			const pendingEntries = replace
				? created.state.entries
				: created.state.entries.filter(
						({ envelope }) => envelope.sequence >= cursor.nextSequence
					);
			projection.projectEntries(
				sessionId,
				pendingEntries,
				created.state,
				cursor,
				replace ? "replace" : "append"
			);
			if (
				!sessionProjectionMatchesState(
					projection.getCursor(sessionId),
					created.state,
					projection.getMaintenanceState().generation
				)
			) {
				throw new SessionLogError(
					"session_projection_blocked",
					sessionId,
					"SQLite projection did not reach the committed Session log head."
				);
			}
			return toReceipt(created.entry, "ready");
		} catch {
			if (
				sessionProjectionMatchesState(
					projection.getCursor(sessionId),
					created.state,
					projection.getMaintenanceState().generation
				)
			) {
				return toReceipt(created.entry, "ready");
			}
			return toReceipt(created.entry, "blocked");
		}
	};

	const withWriteOutcome = async (
		sessionId: SessionId,
		operationId: string,
		operation: () => Promise<SessionWriteOutcome>
	): Promise<SessionWriteOutcome> => {
		try {
			return await withTemporaryWriter(sessionId, operation);
		} catch (error) {
			return sessionWriteOutcomeFromError(operationId, error);
		}
	};

	const createEmptySession = async (input: CreateEmptySessionInput) => {
		const sessionId = input.id ?? toSessionId(randomUUIDv7());
		const operationId = `create-${sessionId}`;
		try {
			const createdAt = input.createdAt ?? new Date();
			return await withTemporaryWriter(sessionId, async () => {
				await projected.open(sessionId);
				await assertSessionWritable(sessionId);
				const created = await createSessionLogFile(
					logRoot,
					sessionId,
					initialCreation({ ...input, id: sessionId }, createdAt),
					fileIo,
					projection.workspaceId,
					() => projection.isBoundToWorkspace(sessionId),
					() => projection.isBoundToAnotherWorkspace(sessionId),
					() => projection.bindSessionToWorkspace(sessionId)
				);
				return {
					created: created.createdNew,
					id: sessionId,
					writeOutcome: projectCreation(created),
				};
			});
		} catch (error) {
			return {
				created: false,
				id: sessionId,
				writeOutcome: sessionWriteOutcomeFromError(operationId, error),
			};
		}
	};

	const createSessionWithExternalizedMessage = async (
		input: CreateSessionInput
	) => {
		const sessionId = input.id ?? toSessionId(randomUUIDv7());
		const operationId = `create-${sessionId}`;
		let message = input.message;
		try {
			return await withTemporaryWriter(sessionId, async () => {
				await projected.open(sessionId);
				await assertSessionWritable(sessionId);
				let lease = pendingCreationAttachmentLeases.get(sessionId);
				if (lease === undefined) {
					lease = await attachmentStore.externalizeMessagesWithLease(
						[input.message],
						undefined,
						{ rejectInvalid: true }
					);
				}
				message = lease?.messages[0] ?? input.message;
				const externalization = lease ?? {
					messages: [message],
					release: async () => undefined,
				};
				const externalizedInput = { ...input, message };
				try {
					const createdAt = input.createdAt ?? new Date();
					const initialRecord =
						input.initialRecord ??
						initialRecordFor(externalizedInput, sessionId);
					const creation: SessionCreation = {
						createdAt,
						createdAtIsExplicit: input.createdAt !== undefined,
						editMode: "hashline",
						initialRecord,
						lastMessageAt: createdAt,
						model: input.model,
						pinned: false,
						thinkingLevel: input.thinkingLevel,
						title: titleFor(externalizedInput),
					};
					const created = await createSessionLogFile(
						logRoot,
						sessionId,
						creation,
						fileIo,
						projection.workspaceId,
						() => projection.isBoundToWorkspace(sessionId),
						() => projection.isBoundToAnotherWorkspace(sessionId),
						() => projection.bindSessionToWorkspace(sessionId)
					);
					const writeOutcome = projectCreation(created);
					if (writeOutcome.kind === "indeterminate") {
						pendingCreationAttachmentLeases.set(sessionId, externalization);
					} else {
						await releasePendingCreationAttachmentLease(
							sessionId,
							externalization
						);
					}
					return {
						created: created.createdNew,
						id: sessionId,
						message,
						writeOutcome,
					};
				} catch (error) {
					const writeOutcome = sessionWriteOutcomeFromError(operationId, error);
					if (writeOutcome.kind === "indeterminate") {
						pendingCreationAttachmentLeases.set(sessionId, externalization);
					} else {
						await releasePendingCreationAttachmentLease(
							sessionId,
							externalization
						);
					}
					return { created: false, id: sessionId, message, writeOutcome };
				}
			});
		} catch (error) {
			return {
				created: false,
				id: sessionId,
				message,
				writeOutcome: sessionWriteOutcomeFromError(operationId, error),
			};
		}
	};
	const createSession = async (input: CreateSessionInput) => {
		const { message: _message, ...created } =
			await createSessionWithExternalizedMessage(input);
		return created;
	};

	const commitSessionRecord = async (
		input: CommitSessionRecordInput
	): Promise<SessionWriteOutcome> => {
		const operationId = `record-${input.record.id}`;
		const writeOutcome = await withWriteOutcome(
			input.sessionId,
			operationId,
			() =>
				commitWrite(input.sessionId, {
					operationId,
					payload: {
						record: input.record,
						...omitUndefined({
							sessionModel: input.sessionModel,
							sessionThinkingLevel: input.sessionThinkingLevel,
						}),
					},
					type: "record.committed",
				})
		);
		if (
			writeOutcome.kind === "indeterminate" &&
			input.externalizationLease !== undefined
		) {
			await trackIndeterminateAttachmentLease(
				input.sessionId,
				operationId,
				input.externalizationLease
			);
		}
		return writeOutcome;
	};
	const getPluginSessionState = async (
		sessionId: SessionId,
		pluginId: string,
		key: string
	): Promise<PluginSessionStateRecord | undefined> => {
		validatePluginSessionStatePluginId(pluginId);
		validatePluginSessionStateKey(key);
		const read = await (await projected.open(sessionId)).atHeadState();
		return read.getPluginSessionState(pluginId, key);
	};
	const mutatePluginSessionState = async (
		sessionId: SessionId,
		pluginId: string,
		mutation: PluginSessionStateMutation
	): Promise<PluginSessionStateMutationResult> => {
		const { key, kind, operationId, schemaVersion } = mutation;
		try {
			validatePluginSessionStatePluginId(pluginId);
			validatePluginSessionStateKey(key);
			validatePluginSessionStateSchemaVersion(schemaVersion);
			if (
				!Number.isSafeInteger(mutation.expectedHistoryGeneration) ||
				mutation.expectedHistoryGeneration < 0
			) {
				throw new Error("Plugin Session State history generation is invalid.");
			}
			if (kind === "set") {
				serializePluginSessionStateValue(mutation.value);
			}
			if (!isValidSessionLogIdentifier(operationId)) {
				throw new Error("Plugin Session State operation ID is invalid.");
			}
			const write: SessionWrite = {
				operationId,
				payload:
					kind === "set"
						? { key, pluginId, schemaVersion, value: mutation.value }
						: { key, pluginId, schemaVersion },
				type: kind === "set" ? "plugin.state-replaced" : "plugin.state-deleted",
			};
			return await withTemporaryWriter(sessionId, async () => {
				await assertSessionWritable(sessionId);
				const projectedRead = await (
					await projected.open(sessionId)
				).atHeadState();
				const { state } = projectedRead;
				const historyTree = buildSessionHistoryTreeEntries(
					state,
					sessionId,
					state.nextSequence - 1
				);
				if (
					historyTree.historyGeneration !== mutation.expectedHistoryGeneration
				) {
					return {
						kind: "written",
						writeOutcome: sessionWriteOutcomeFromError(
							operationId,
							new SessionLogError(
								"session_operation_conflict",
								sessionId,
								"Plugin Session State belongs to a different history path.",
								{ operationId }
							)
						),
					};
				}
				if (testObserver?.onPluginWriteGenerationValidated !== undefined) {
					await testObserver.onPluginWriteGenerationValidated(write);
				}
				const historyAwareWrite = withSessionHistoryReferences(
					sessionId,
					state,
					write
				);
				const existingOperation = findOperation(
					state,
					historyAwareWrite,
					sessionId
				);
				if (existingOperation === undefined) {
					const previous = projectedRead.getPluginSessionState(pluginId, key);
					if (
						previous !== undefined &&
						previous.schemaVersion !== schemaVersion
					) {
						return {
							kind: "schema-version-mismatch",
							storedSchemaVersion: previous.schemaVersion,
						};
					}
				}
				try {
					const committed = await append(sessionId, write, {
						generation: mutation.expectedHistoryGeneration,
						message:
							"Plugin Session State belongs to a different history path.",
					});
					return {
						kind: "written",
						writeOutcome: toReceipt(committed.entry, "ready"),
					};
				} catch (error) {
					return {
						kind: "written",
						writeOutcome: sessionWriteOutcomeFromError(operationId, error),
					};
				}
			});
		} catch (error) {
			return {
				kind: "written",
				writeOutcome: sessionWriteOutcomeFromError(operationId, error),
			};
		}
	};
	const appendPluginSessionHistoryEntry = async (
		sessionId: SessionId,
		pluginId: string,
		input: PluginSessionHistoryAppendInput
	): Promise<PluginSessionHistoryAppendResult> => {
		const entryId = sessionHistoryEntryIdForOperation(
			sessionId,
			input.operationId
		);
		try {
			validatePluginSessionHistoryPluginId(pluginId);
			validatePluginSessionHistoryType(input.type);
			if (!isValidSessionLogIdentifier(input.operationId)) {
				throw new Error("Plugin Session History operation ID is invalid.");
			}
			if (
				!Number.isSafeInteger(input.expectedHistoryGeneration) ||
				input.expectedHistoryGeneration < 0
			) {
				throw new Error(
					"Plugin Session History history generation is invalid."
				);
			}
			const payload = copyPluginSessionHistoryPayload(input.payload);
			return await withTemporaryWriter(sessionId, async () => {
				await assertSessionWritable(sessionId);
				const state = (await (await projected.open(sessionId)).atHeadState())
					.state;
				const historyTree = buildSessionHistoryTreeEntries(
					state,
					sessionId,
					state.nextSequence - 1
				);
				if (historyTree.historyGeneration !== input.expectedHistoryGeneration) {
					return {
						entryId,
						writeOutcome: sessionWriteOutcomeFromError(
							input.operationId,
							new SessionLogError(
								"session_operation_conflict",
								sessionId,
								"Plugin Session History entry belongs to a different history path.",
								{ operationId: input.operationId }
							)
						),
					};
				}
				if (testObserver?.onPluginWriteGenerationValidated !== undefined) {
					await testObserver.onPluginWriteGenerationValidated({
						operationId: input.operationId,
						payload: { entryType: input.type, payload, pluginId },
						type: "plugin.entry-appended",
					});
				}
				try {
					const committed = await append(
						sessionId,
						{
							operationId: input.operationId,
							payload: { entryType: input.type, payload, pluginId },
							type: "plugin.entry-appended",
						},
						{
							generation: input.expectedHistoryGeneration,
							message:
								"Plugin Session History entry belongs to a different history path.",
						}
					);
					return {
						entryId,
						writeOutcome: toReceipt(committed.entry, "ready"),
					};
				} catch (error) {
					return {
						entryId,
						writeOutcome: sessionWriteOutcomeFromError(
							input.operationId,
							error
						),
					};
				}
			});
		} catch (error) {
			return {
				entryId,
				writeOutcome: sessionWriteOutcomeFromError(input.operationId, error),
			};
		}
	};
	const hasSessionHistoryEntry = async (
		sessionId: SessionId,
		entryId: SessionHistoryEntryId
	): Promise<boolean> => {
		const state = (await (await projected.open(sessionId)).atHeadState()).state;
		return historyEntryExists(state, entryId);
	};
	const navigateSessionHistory = async (
		sessionId: SessionId,
		request: SessionHistoryNavigationRequest
	): Promise<SessionWriteOutcome> =>
		withWriteOutcome(sessionId, request.operationId, async () => {
			await assertSessionWritable(sessionId);
			const state = (await (await projected.open(sessionId)).atHeadState())
				.state;
			return await commitWrite(sessionId, {
				operationId: request.operationId,
				payload: {
					activeLeafId: request.targetEntryId,
					previousActiveLeafId: activeHistoryLeafFromState(state),
				},
				type: "session.history-navigated",
			});
		});

	const appendContextEdit = async (
		sessionId: SessionId,
		input: SessionContextEdit
	): Promise<SessionWriteOutcome> => {
		const edit = sessionContextEditSchema.parse(input);
		return withWriteOutcome(sessionId, edit.operationId, () =>
			commitWrite(sessionId, {
				operationId: edit.operationId,
				payload: edit,
				type: "context.edited",
			})
		);
	};
	const updateSessionSubmission = async (
		input: UpdateSessionSubmissionInput
	): Promise<SessionWriteOutcome> => {
		const operationId = input.operationId ?? randomUUIDv7();
		return withWriteOutcome(input.sessionId, operationId, () =>
			commitWrite(input.sessionId, {
				operationId,
				payload: omitUndefined({
					failure: input.failure,
					messageId: input.messageId,
					recordId: input.recordId,
					status: input.status,
					submissionId: input.submissionId,
				}),
				type: "submission.status-updated",
			})
		);
	};
	const updateSession = async (
		sessionId: SessionId,
		data: UpdateSessionInput
	): Promise<SessionWriteOutcome> => {
		const payload = omitUndefined({ title: data.title, pinned: data.pinned });
		const operationId = data.operationId ?? randomUUIDv7();
		return withWriteOutcome(sessionId, operationId, () =>
			commitWrite(sessionId, {
				operationId,
				payload,
				type: "session.metadata-updated",
			})
		);
	};
	const setEditMode = async (
		sessionId: SessionId,
		mode: EditMode,
		operationId?: string
	): Promise<SessionWriteOutcome> => {
		const resolvedOperationId = operationId ?? randomUUIDv7();
		return withWriteOutcome(sessionId, resolvedOperationId, () =>
			commitWrite(sessionId, {
				operationId: resolvedOperationId,
				payload: { editMode: mode },
				type: "session.metadata-updated",
			})
		);
	};
	const existingUsageCreatedAt = async (
		input: CreateSessionUsageEntryInput,
		operationId: string
	): Promise<Date | undefined> => {
		const logPath = resolveSessionLogFilePath(
			path.resolve(logRoot),
			input.sessionId
		);
		const { state } = await readLog(logPath, input.sessionId);
		const previous = state.entries.find(
			({ envelope }) =>
				envelope.operationId === operationId &&
				envelope.type === "usage.committed"
		);
		if (previous === undefined) {
			return;
		}
		const { createdAt, ...previousPayload } = previous.envelope.payload;
		const previousSemanticPayload = {
			compactionId: previousPayload.compactionId ?? null,
			costUsd: previousPayload.costUsd ?? null,
			id: previousPayload.id,
			kind: previousPayload.kind,
			model: previousPayload.model,
			usage: previousPayload.usage,
		};
		const requestedSemanticPayload = {
			compactionId: input.compactionId ?? null,
			costUsd: input.costUsd,
			id: input.id,
			kind: input.kind,
			model: input.model,
			usage: input.usage,
		};
		if (
			!isCanonicalTimestamp(createdAt) ||
			sessionLogOperationDigest("usage.committed", previousSemanticPayload) !==
				sessionLogOperationDigest("usage.committed", requestedSemanticPayload)
		) {
			return;
		}
		return new Date(createdAt);
	};
	const isLegacyPendingUsageTruncation = (
		pendingIntent: SessionWriteIntent | undefined,
		operationId: string,
		error: unknown
	): boolean =>
		pendingIntent?.operationId === operationId &&
		pendingIntent.type === "usage.committed" &&
		pendingIntent.timestamp === undefined &&
		error instanceof SessionLogError &&
		error.code === "session_log_truncated";
	const retryableUsageCreatedAt = async (
		input: CreateSessionUsageEntryInput,
		operationId: string
	): Promise<Date> => {
		if (input.createdAt !== undefined) {
			return input.createdAt;
		}
		const pendingIntent = await readSessionWriteIntent(
			logRoot,
			input.sessionId,
			fileIo
		);
		if (
			pendingIntent?.operationId === operationId &&
			pendingIntent.type === "usage.committed" &&
			pendingIntent.timestamp !== undefined
		) {
			return new Date(pendingIntent.timestamp);
		}
		try {
			return (await existingUsageCreatedAt(input, operationId)) ?? new Date();
		} catch (error) {
			if (
				isCode(error, "ENOENT") ||
				isLegacyPendingUsageTruncation(pendingIntent, operationId, error)
			) {
				return new Date();
			}
			throw error;
		}
	};

	const createSessionUsageEntry = async (
		input: CreateSessionUsageEntryInput
	): Promise<{
		entry?: SessionUsageEntry;
		writeOutcome: SessionWriteOutcome;
	}> => {
		const operationId = `usage-${input.id}`;
		const writeOutcome = await withWriteOutcome(
			input.sessionId,
			operationId,
			async () => {
				const createdAt = await retryableUsageCreatedAt(input, operationId);
				const payload = {
					compactionId: input.compactionId ?? null,
					costUsd: input.costUsd,
					createdAt: createdAt.toISOString(),
					id: input.id,
					kind: input.kind,
					model: input.model,
					usage: input.usage,
				};
				return commitWrite(input.sessionId, {
					operationId,
					payload,
					type: "usage.committed",
				});
			}
		);
		if (
			writeOutcome.kind !== "committed" ||
			writeOutcome.projection !== "ready"
		) {
			return { writeOutcome };
		}
		try {
			const entries = await (
				await (await projected.open(input.sessionId)).atHead()
			).listSessionUsageEntries();
			const entry = entries.find(({ id }) => id === input.id);
			if (entry !== undefined) {
				return { entry, writeOutcome };
			}
		} catch {
			// The JSONL commit remains authoritative when its read projection is unavailable.
		}
		return {
			writeOutcome: { ...writeOutcome, projection: "blocked" },
		};
	};
	const assertCompactionRetryTimestampRecoverable = (
		input: AppendSessionCompactionInput,
		operationId: string,
		matchingIntent: SessionWriteIntent | undefined,
		retryCreatedAt: string | undefined
	): void => {
		if (
			matchingIntent === undefined ||
			retryCreatedAt !== undefined ||
			input.createdAt !== undefined
		) {
			return;
		}
		throw new SessionLogError(
			"session_log_write_indeterminate",
			input.sessionId,
			"Legacy pending compaction has no recoverable creation timestamp.",
			{
				offset: matchingIntent.expectedOffset,
				operationId,
				sequence: matchingIntent.sequence,
			}
		);
	};

	const prepareCompactionRetry = async (
		input: AppendSessionCompactionInput,
		operationId: string,
		pendingIntent: SessionWriteIntent | undefined
	): Promise<
		Readonly<{
			envelopeTimestamp?: string;
			retryInput: AppendSessionCompactionInput;
			state: SessionLogState;
		}>
	> => {
		const matchingIntent =
			pendingIntent?.operationId === operationId &&
			pendingIntent.type === "compaction.committed"
				? pendingIntent
				: undefined;
		const pendingAppend =
			matchingIntent === undefined
				? undefined
				: await stateForPendingAppend(input.sessionId, matchingIntent);
		const state =
			pendingAppend?.state ??
			(await (await projected.open(input.sessionId)).atHeadState()).state;
		const retryCreatedAt =
			pendingAppend?.createdAt ?? matchingIntent?.timestamp;
		assertCompactionRetryTimestampRecoverable(
			input,
			operationId,
			matchingIntent,
			retryCreatedAt
		);
		const recoveredCreatedAt =
			retryCreatedAt === undefined ? undefined : new Date(retryCreatedAt);
		const envelopeTimestamp =
			matchingIntent === undefined
				? undefined
				: (matchingIntent.timestamp ??
					pendingAppend?.envelopeTimestamp ??
					input.createdAt?.toISOString());
		const retryInput =
			recoveredCreatedAt === undefined
				? input
				: {
						...input,
						completedAt:
							input.completedAt ?? input.createdAt ?? recoveredCreatedAt,
						createdAt: input.createdAt ?? recoveredCreatedAt,
					};
		return {
			...omitUndefined({ envelopeTimestamp }),
			retryInput,
			state,
		};
	};

	const assertPendingCompactionMatches = (
		pendingIntent: SessionWriteIntent | undefined,
		operationId: string,
		payload: Readonly<Record<string, unknown>>,
		sessionId: SessionId,
		state: SessionLogState
	): void => {
		if (
			pendingIntent?.operationId !== operationId ||
			pendingIntent.type !== "compaction.committed"
		) {
			return;
		}
		const preparedWrite = withSessionHistoryReferences(sessionId, state, {
			operationId,
			payload,
			type: "compaction.committed",
		});
		assertSameSessionWriteIntent(
			pendingIntent,
			{
				operationDigest: sessionLogOperationDigest(
					preparedWrite.type,
					preparedWrite.payload
				),
				operationId,
				type: preparedWrite.type,
			},
			sessionId
		);
	};

	const assertCompactionReferencesIfNew = (
		state: SessionLogState,
		compaction: SessionCompaction,
		operationId: string
	): void => {
		if (
			state.entries.some(({ envelope }) => envelope.operationId === operationId)
		) {
			return;
		}
		const availableMessageIds = new Set(
			state.entries.flatMap(
				(entry) =>
					recordFromSessionLogEntry(entry)?.messages.map(({ id }) => id) ?? []
			)
		);
		assertCompactionMessageReferences(compaction, availableMessageIds);
	};

	const appendCompaction = async (input: AppendSessionCompactionInput) => {
		const id: CompactionId = input.id ?? toCompactionId(randomUUIDv7());
		const operationId = `compaction-${id}`;
		const result = await withTemporaryWriter(input.sessionId, async () => {
			await projected.open(input.sessionId);
			await assertSessionWritable(input.sessionId);
			const pendingIntent = await readSessionWriteIntent(
				logRoot,
				input.sessionId,
				fileIo
			);
			const { envelopeTimestamp, retryInput, state } =
				await prepareCompactionRetry(input, operationId, pendingIntent);
			const { compaction, payload } = compactionForAppend(
				retryInput,
				id,
				operationId,
				state
			);
			assertPendingCompactionMatches(
				pendingIntent,
				operationId,
				payload,
				input.sessionId,
				state
			);
			assertCompactionReferencesIfNew(state, compaction, operationId);
			const write: SessionWrite = omitUndefined({
				envelopeTimestamp,
				operationId,
				payload,
				type: "compaction.committed",
			});
			const writeOutcome = await commitWrite(input.sessionId, write);
			return writeOutcome.kind === "committed"
				? { compaction, writeOutcome }
				: { writeOutcome };
		}).catch((error) => ({
			writeOutcome: sessionWriteOutcomeFromError(operationId, error),
		}));
		if (
			result.writeOutcome.kind === "indeterminate" &&
			input.externalizationLease !== undefined
		) {
			await trackIndeterminateAttachmentLease(
				input.sessionId,
				operationId,
				input.externalizationLease
			);
		}
		return result;
	};
	const deletionWrite = async (
		sessionId: SessionId,
		operationId: string
	): Promise<
		| Readonly<{ logId: string; receipt: SessionDeletionReceipt }>
		| Readonly<{ writeOutcome: SessionWriteOutcome }>
	> => {
		const pendingIntent = await sessionLog.readWriteIntent(sessionId);
		if (pendingIntent?.operationId === operationId) {
			const { state } = await sessionLog.read(sessionId);
			const writeOutcome = await commitWrite(sessionId, {
				operationId,
				payload: {},
				type: "session.deleted",
			});
			return writeOutcome.kind === "committed"
				? { logId: state.logId, receipt: writeOutcome }
				: { writeOutcome };
		}
		const { state } = await sessionLog.read(sessionId);
		const deletion = findOperation(
			state,
			{ operationId, payload: {}, type: "session.deleted" },
			sessionId
		);
		if (deletion !== undefined) {
			return {
				logId: state.logId,
				receipt: {
					entryHash: deletion.envelope.entryHash,
					operationId,
					sequence: deletion.envelope.sequence,
				},
			};
		}
		await assertSessionDeletionAllowed(sessionId);
		const writeOutcome = await commitWrite(sessionId, {
			operationId,
			payload: {},
			type: "session.deleted",
		});
		if (writeOutcome.kind !== "committed") {
			return { writeOutcome };
		}
		return { logId: state.logId, receipt: writeOutcome };
	};
	const clearPendingDeletionWriteIntent = async (
		sessionId: SessionId,
		operationId: string
	): Promise<void> => {
		const pendingIntent = await sessionLog.readWriteIntent(sessionId);
		if (pendingIntent === undefined) {
			return;
		}
		if (
			pendingIntent.type !== "session.deleted" ||
			pendingIntent.operationId !== operationId
		) {
			throw new SessionLogError(
				"session_operation_conflict",
				sessionId,
				"Session deletion conflicts with a different pending Session write."
			);
		}
		await sessionLog.clearWriteIntent(pendingIntent);
	};

	const removeDeletedSessionLog = async (
		sessionId: SessionId,
		marker: Readonly<{ logId: string; receipt: SessionDeletionReceipt }>
	): Promise<Readonly<{ logRemoved: boolean; markerDurable: boolean }>> => {
		let markerDurable = false;
		try {
			await ensureDirectoryDurable(logRoot);
			await writeDeletedMarker(
				logRoot,
				sessionId,
				marker.logId,
				marker.receipt,
				fileIo
			);
			markerDurable = true;
			await clearPendingDeletionWriteIntent(
				sessionId,
				marker.receipt.operationId
			);
			await sessionLog.removeLog(sessionId);
			return { logRemoved: true, markerDurable };
		} catch {
			return { logRemoved: false, markerDurable };
		}
	};
	const deletionCleanupPending = (
		receipt: SessionWriteReceipt
	): SessionDeletionOutcome => ({
		code: "session_cleanup_pending",
		kind: "cleanup-pending",
		message:
			"Session deletion is committed, but local cleanup is still pending.",
		operationId: receipt.operationId,
		receipt,
	});
	const finalizeDeletion = async (
		sessionId: SessionId,
		receipt: SessionWriteReceipt,
		markerDurable: boolean,
		logRemoved: boolean
	): Promise<SessionDeletionOutcome> => {
		if (!markerDurable) {
			return { ...receipt, projection: "blocked" };
		}
		if (!logRemoved) {
			return deletionCleanupPending(receipt);
		}
		try {
			await projectionStore.deleteSession(sessionId);
			await collectAttachments();
			return { ...receipt, projection: "ready" };
		} catch {
			return deletionCleanupPending(receipt);
		}
	};
	const deleteSession = async (
		sessionId: SessionId
	): Promise<SessionDeletionOutcome> => {
		const operationId = sessionDeletionOperationId(sessionId);
		let receipt: SessionWriteReceipt | undefined;
		let markerDurable = false;
		try {
			return await withTemporaryWriter(
				sessionId,
				async () => {
					let logRemoved = false;
					let writeOutcome: SessionWriteOutcome | undefined;
					await withSessionCatalogLifecycleGate(logRoot, async () => {
						const marker = await sessionLog.readDeletedMarker(sessionId);
						if (marker !== undefined) {
							receipt = {
								entryHash: marker.entryHash,
								kind: "committed",
								operationId: marker.operationId,
								projection: "blocked",
								sequence: marker.sequence,
							};
							const cleanup = await removeDeletedSessionLog(sessionId, {
								logId: marker.logId,
								receipt: marker,
							});
							markerDurable = cleanup.markerDurable;
							logRemoved = cleanup.logRemoved;
							if (markerDurable) {
								projectionStore.markSessionDeleted(sessionId);
							}
							return;
						}
						await assertSessionWritable(sessionId);
						const deletion = await deletionWrite(sessionId, operationId);
						if ("writeOutcome" in deletion) {
							writeOutcome = deletion.writeOutcome;
							return;
						}
						receipt = {
							...deletion.receipt,
							kind: "committed",
							projection: "blocked",
						};
						const cleanup = await removeDeletedSessionLog(sessionId, {
							logId: deletion.logId,
							receipt: deletion.receipt,
						});
						markerDurable = cleanup.markerDurable;
						logRemoved = cleanup.logRemoved;
						if (markerDurable) {
							projectionStore.markSessionDeleted(sessionId);
						}
					});
					if (writeOutcome !== undefined) {
						return writeOutcome;
					}
					if (receipt === undefined) {
						throw new Error(
							"The committed Session deletion receipt is missing."
						);
					}
					return await finalizeDeletion(
						sessionId,
						receipt,
						markerDurable,
						logRemoved
					);
				},
				undefined,
				true,
				() => testObserver?.onSessionDeletionWriterOperationEnqueued?.()
			);
		} catch (error) {
			if (receipt === undefined) {
				return sessionWriteOutcomeFromError(operationId, error);
			}
			return markerDurable
				? deletionCleanupPending(receipt)
				: { ...receipt, projection: "blocked" };
		}
	};
	const assertSessionDeletionAllowed = async (
		sessionId: SessionId
	): Promise<void> => {
		const recovery = projectionStore.fileObservationStore?.recovery;
		if (recovery === undefined) {
			return;
		}
		await recovery.ensureReady?.();
		const unresolved = (await recovery.listUnresolvedRecoveries()).filter(
			(entry) => entry.originSessionId === sessionId
		);
		if (unresolved.length === 0) {
			return;
		}
		const error = new Error(
			"Session deletion is blocked until its unresolved recovery is resolved, exported, discarded, or cancelled."
		) as Error & { code: string; details: Record<string, unknown> };
		error.code = "session-recovery-required";
		error.details = {
			actions: ["resolve", "export", "discard", "cancel"],
			recoveryIds: unresolved.map(({ id }) => id),
		};
		throw error;
	};
	const assertResetAllowed = (): Promise<void> =>
		projectionStore.assertResetAllowed();

	const findSessionLogIds = async (): Promise<SessionId[]> => {
		await ensureDirectoryDurable(logRoot);
		const root = await fs.realpath(logRoot);
		const entries = await fs.readdir(root, { withFileTypes: true });
		const sessionIds: SessionId[] = [];
		for (const entry of entries) {
			if (!entry.isFile()) {
				continue;
			}
			const sessionId = parseSessionLogFileName(entry.name);
			if (sessionId !== undefined) {
				sessionIds.push(sessionId);
			}
		}
		return sessionIds.sort();
	};

	const findDeletedMarkerSessionIds = async (): Promise<SessionId[]> => {
		const deletedRoot = path.join(await sessionControlRoot(logRoot), "deleted");
		let entries: string[];
		try {
			entries = await fs.readdir(deletedRoot);
		} catch (error) {
			if (isCode(error, "ENOENT")) {
				return [];
			}
			throw error;
		}
		return entries
			.filter((entry) => entry.endsWith(".json"))
			.map((entry) => toSessionId(entry.slice(0, -".json".length)))
			.filter(isValidSessionId)
			.sort();
	};

	const readCatalogSnapshot = async (): Promise<
		Readonly<{ deleted: SessionId[]; published: SessionId[] }>
	> => {
		const boundSessionIds = new Set(projection.listAllBoundSessionIds());
		const published = await findSessionLogIds();
		return {
			deleted: await findDeletedMarkerSessionIds(),
			published: published.filter((sessionId) =>
				boundSessionIds.has(sessionId)
			),
		};
	};

	const findPendingDeletionIntentSessionIds = async (): Promise<
		SessionId[]
	> => {
		const intentRoot = path.join(
			await sessionControlRoot(logRoot),
			"indeterminate"
		);
		let entries: string[];
		try {
			entries = await fs.readdir(intentRoot);
		} catch (error) {
			if (isCode(error, "ENOENT")) {
				return [];
			}
			throw error;
		}
		const candidates = entries
			.filter((entry) => entry.endsWith(".json"))
			.map((entry) => toSessionId(entry.slice(0, -".json".length)))
			.filter(
				(sessionId) =>
					isValidSessionId(sessionId) &&
					projection.isBoundToWorkspace(sessionId)
			)
			.sort();
		const pending: SessionId[] = [];
		for (const sessionId of candidates) {
			const intent = await sessionLog.readWriteIntent(sessionId);
			if (intent?.type !== "session.deleted") {
				continue;
			}
			if (intent.operationId !== sessionDeletionOperationId(sessionId)) {
				throw new SessionLogError(
					"session_operation_conflict",
					sessionId,
					"Pending Session deletion intent has an unexpected operation ID."
				);
			}
			pending.push(sessionId);
		}
		return pending;
	};

	const findResetSessionIds = async (): Promise<SessionId[]> =>
		[
			...new Set([
				...(await findSessionLogIds()),
				...(await findDeletedMarkerSessionIds()),
			]),
		].sort();

	const preflightResetTargets = async (
		sessionIds: readonly SessionId[]
	): Promise<void> => {
		const root = await fs.realpath(logRoot);
		const published = new Set(await findSessionLogIds());
		const bound = new Set(projection.listAllBoundSessionIds());
		for (const sessionId of sessionIds) {
			const marker = await sessionLog.readDeletedMarker(sessionId);
			if (!published.has(sessionId)) {
				if (marker === undefined) {
					throw new Error(
						`Session reset target ${sessionId} has neither a published log nor a deletion marker.`
					);
				}
				continue;
			}
			const { state } = await readLog(
				resolveSessionLogFilePath(root, sessionId),
				sessionId
			);
			if (marker === undefined) {
				if (!bound.has(sessionId)) {
					throw new Error(
						`Session reset target ${sessionId} has no Workspace binding.`
					);
				}
				continue;
			}
			const deletion = state.entries.find(
				({ envelope }) => envelope.type === "session.deleted"
			);
			if (
				state.logId !== marker.logId ||
				deletion?.envelope.type !== "session.deleted" ||
				deletion.envelope.entryHash !== marker.entryHash ||
				deletion.envelope.operationId !== marker.operationId ||
				deletion.envelope.sequence !== marker.sequence
			) {
				throw new SessionLogError(
					"session_log_corrupt",
					sessionId,
					"Session deletion marker does not match its published log."
				);
			}
		}
	};

	const resetSessionLog = async (sessionId: SessionId): Promise<void> => {
		const existingMarker = await sessionLog.readDeletedMarker(sessionId);
		let logId: string;
		let receipt: SessionDeletionReceipt;
		if (existingMarker === undefined) {
			const deletion = await appendResetDeletion(sessionId);
			logId = deletion.logId;
			receipt = deletion.receipt;
			await sessionLog.writeDeletedMarker(sessionId, logId, receipt);
		} else {
			logId = existingMarker.logId;
			receipt = existingMarker;
			await sessionLog.writeDeletedMarker(sessionId, logId, receipt);
		}
		await clearPendingDeletionWriteIntent(sessionId, receipt.operationId);
		await sessionLog.removeLog(sessionId);
	};

	const resetSessionLogForLifecycle = async (
		sessionId: SessionId
	): Promise<void> => {
		try {
			await resetSessionLog(sessionId);
		} catch (error) {
			const marker = await sessionLog.readDeletedMarker(sessionId);
			if (marker === undefined) {
				throw error;
			}
			try {
				await writeDeletedMarker(
					logRoot,
					sessionId,
					marker.logId,
					marker,
					fileIo
				);
			} catch {
				throw error;
			}
			throw new SessionCleanupPendingError([marker.operationId], error);
		}
	};

	const resetSessionDataUnderCatalogGate = async (
		lockedSessionIds: ReadonlySet<SessionId>
	): Promise<boolean> => {
		const latestSessionIds = await findResetSessionIds();
		if (
			latestSessionIds.some((sessionId) => !lockedSessionIds.has(sessionId))
		) {
			return false;
		}
		await assertResetAllowed();
		await preflightResetTargets(latestSessionIds);
		for (const sessionId of latestSessionIds) {
			await resetSessionLogForLifecycle(sessionId);
		}
		const operationIds = latestSessionIds.map(sessionDeletionOperationId);
		try {
			await projectionStore.resetSessionData();
		} catch (error) {
			throw new SessionCleanupPendingError(operationIds, error);
		}
		return true;
	};

	const resetSessionData = async (): Promise<void> => {
		await assertResetAllowed();
		await ensureDirectoryDurable(logRoot);
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const sessionIds = await findResetSessionIds();
			const lockedSessionIds = new Set(sessionIds);
			const writers: SessionWriterLock[] = [];
			let resetCompleted = false;
			try {
				for (const sessionId of sessionIds) {
					writers.push(await acquireSessionWriterLock(logRoot, sessionId));
				}
				resetCompleted = await withSessionCatalogLifecycleGate(logRoot, () =>
					resetSessionDataUnderCatalogGate(lockedSessionIds)
				);
				if (resetCompleted) {
					try {
						await collectAttachments(0);
					} catch (error) {
						throw new SessionCleanupPendingError(
							sessionIds.map(sessionDeletionOperationId),
							error
						);
					}
					return;
				}
			} finally {
				for (const writer of writers.reverse()) {
					await writer.release();
				}
			}
			await Bun.sleep(10);
		}
		throw new Error(
			"Session catalog kept changing during reset; retry the operation."
		);
	};

	const readThroughHandle = async <Result>(
		sessionId: SessionId,
		read: (view: ProjectedSessionStateRead) => Promise<Result>,
		fallback: () => Promise<Result>
	): Promise<Result> => {
		let view: ProjectedSessionStateRead | undefined;
		try {
			await reconcileDeletedSessionIfNeeded(sessionId);
			view = await (await projected.open(sessionId)).atHeadState();
		} catch (error) {
			if (!isCode(error, "ENOENT")) {
				throw error;
			}
			const projectedSessions = await projected.listSessions();
			if (projectedSessions.some((session) => session.id === sessionId)) {
				throw new SessionLogError(
					"session_log_corrupt",
					sessionId,
					"A projected Session is missing its authoritative JSONL log."
				);
			}
		}
		return view === undefined ? await fallback() : await read(view);
	};

	const catalogIssue = (
		sessionId: SessionId,
		error: unknown
	): SessionCatalogIssue => {
		let code = "session_catalog_read_failed";
		let message = "The authoritative Session log could not be read.";
		if (error instanceof SessionLogError) {
			code = error.code;
			message = error.message;
		} else if (typeof error === "object" && error !== null) {
			const errorCode = Reflect.get(error, "code");
			if (typeof errorCode === "string") {
				code = errorCode;
			}
		}
		return {
			...omitUndefined(
				error instanceof SessionLogError
					? {
							offset: error.offset,
							operationId: error.operationId,
							sequence: error.sequence,
						}
					: {}
			),
			code,
			message,
			sessionId,
		};
	};

	const projectExistingSessionLogs = async (
		root: string
	): Promise<{
		issues: Map<SessionId, SessionCatalogIssue>;
		sessionIds: Set<SessionId>;
	}> => {
		const entries = await fs.readdir(root, { withFileTypes: true });
		const issues = new Map<SessionId, SessionCatalogIssue>();
		const sessionIds = new Set<SessionId>();
		for (const entry of entries) {
			if (!entry.isFile()) {
				continue;
			}
			const sessionId = parseSessionLogFileName(entry.name);
			if (sessionId === undefined) {
				continue;
			}
			sessionIds.add(sessionId);
			try {
				await (await projected.open(sessionId)).atHeadState();
			} catch (error) {
				if (
					(error instanceof SessionLogError &&
						error.code === "session_deleted") ||
					(error instanceof Error && error.message === "Session not found")
				) {
					continue;
				}
				issues.set(sessionId, catalogIssue(sessionId, error));
			}
		}
		return { issues, sessionIds };
	};

	const listPendingSessionWriteIntentIds = async (): Promise<SessionId[]> => {
		let markerNames: string[];
		try {
			markerNames = await fs.readdir(
				path.join(await sessionControlRoot(logRoot), "indeterminate")
			);
		} catch (error) {
			if (isCode(error, "ENOENT")) {
				return [];
			}
			throw error;
		}
		const sessionIds: SessionId[] = [];
		for (const markerName of markerNames) {
			if (!markerName.endsWith(".json")) {
				continue;
			}
			const sessionIdValue = markerName.slice(0, -".json".length);
			if (isValidSessionId(sessionIdValue)) {
				sessionIds.push(toSessionId(sessionIdValue));
			}
		}
		return sessionIds;
	};

	const assertPublishedSessionCreationLogExists = async (
		root: string,
		sessionId: SessionId,
		intent: SessionWriteIntent
	): Promise<boolean> => {
		const logPath = resolveSessionLogFilePath(root, sessionId);
		const logInfo = await fs.lstat(logPath).catch((error) => {
			if (isCode(error, "ENOENT")) {
				return;
			}
			throw error;
		});
		if (logInfo === undefined) {
			return false;
		}
		if (!logInfo.isFile() || logInfo.isSymbolicLink()) {
			throw new SessionLogError(
				"session_log_corrupt",
				sessionId,
				"Published Session creation has an invalid authoritative log file.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
		return true;
	};

	const assertNoUnresolvedOwnedSessionCreations = async (
		root: string
	): Promise<void> => {
		for (const sessionId of await listPendingSessionWriteIntentIds()) {
			if (
				projection.isBoundToWorkspace(sessionId) ||
				projection.isBoundToAnotherWorkspace(sessionId)
			) {
				continue;
			}
			const intent = await sessionLog.readWriteIntent(sessionId);
			if (
				intent?.type !== "session.created" ||
				intent.workspaceId !== projection.workspaceId
			) {
				continue;
			}
			if (
				!(await assertPublishedSessionCreationLogExists(
					root,
					sessionId,
					intent
				))
			) {
				continue;
			}
			throw new SessionLogError(
				"session_log_write_indeterminate",
				sessionId,
				"Published Session creation must be retried before its catalog entry can be read.",
				{
					offset: intent.expectedOffset,
					operationId: intent.operationId,
					sequence: intent.sequence,
				}
			);
		}
	};

	const collectCatalogSessions = async (
		projected: readonly Session[],
		sessionIds: ReadonlySet<SessionId>,
		issues: Map<SessionId, SessionCatalogIssue>
	): Promise<Session[]> => {
		const sessions: Session[] = [];
		for (const session of projected) {
			try {
				await checkDeletedMarker(session.id);
			} catch (error) {
				if (
					error instanceof SessionLogError &&
					error.code === "session_deleted"
				) {
					continue;
				}
				issues.set(session.id, catalogIssue(session.id, error));
				continue;
			}
			if (issues.has(session.id)) {
				continue;
			}
			if (!sessionIds.has(session.id)) {
				issues.set(
					session.id,
					catalogIssue(
						session.id,
						new SessionLogError(
							"session_log_corrupt",
							session.id,
							"A projected Session is missing its authoritative JSONL log."
						)
					)
				);
				continue;
			}
			sessions.push(session);
		}
		return sessions;
	};

	const listSessionCatalog = async (
		reconcileDeletions = true
	): Promise<SessionCatalogResult> => {
		await ensureDirectoryDurable(logRoot);
		const deletionIssues = reconcileDeletions
			? await reconcileDeletedSessions()
			: [];
		const { issues, sessionIds } = await projectExistingSessionLogs(
			await fs.realpath(logRoot)
		);
		for (const issue of deletionIssues) {
			issues.set(issue.sessionId, issue);
		}
		const projectedSessions = await projected.listSessions();
		const sessions = await collectCatalogSessions(
			projectedSessions,
			sessionIds,
			issues
		);
		return { issues: [...issues.values()], sessions };
	};

	const listSessions = async (): Promise<Session[]> =>
		(await listSessionCatalog()).sessions;

	const listRecentModelSelections = async (
		limit: number
	): Promise<ProviderModelSelection[]> =>
		await projected.listRecentModelSelections(limit);

	const readCatalogPageInsideLifecycleGate = async (
		cursor: SessionCatalogPageCursor | undefined,
		limit: number
	) =>
		withSessionCatalogLifecycleGate(logRoot, async () => {
			const page = await projected.readCatalogPage({
				...(cursor === undefined ? {} : { cursor }),
				limit,
			});
			for (const session of page.sessions) {
				try {
					await checkDeletedMarker(session.id);
				} catch (error) {
					if (isCode(error, "session_deleted")) {
						throw new SessionPaginationError(
							"cursor_expired",
							"Session catalog changed while this page was being read. Refresh the catalog."
						);
					}
					throw error;
				}
			}
			return page;
		});

	const listSessionsPage = async (
		options: SessionPageOptions = {}
	): Promise<SessionCatalogPage> => {
		await projected.reconcileDeleted();
		const limit = parseSessionPageLimit(options.limit);
		let cursor: SessionCatalogPageCursor | undefined;
		if (options.cursor !== undefined) {
			const decoded = decodeSessionPageToken(options.cursor, "catalog");
			if (decoded.kind !== "catalog-page") {
				throw new SessionPaginationError(
					"cursor_invalid",
					"Session cursor is invalid."
				);
			}
			cursor = decoded;
		}
		const page = await readCatalogPageInsideLifecycleGate(cursor, limit);
		const nextCursor =
			page.hasMore && page.lastKey !== undefined
				? encodeSessionPageToken({
						...page.readPoint,
						after: page.lastKey,
						kind: "catalog-page",
					})
				: undefined;
		return {
			...(nextCursor === undefined ? {} : { nextCursor }),
			readPoint: encodeSessionPageToken(page.readPoint),
			sessions: page.sessions,
		};
	};

	const readSessionHistoryPage = async (
		sessionId: SessionId,
		options: SessionPageOptions = {}
	): Promise<SessionHistoryPage> => {
		await projected.reconcileDeleted();
		const limit = parseSessionPageLimit(options.limit);
		let cursor: SessionHistoryPageCursor | undefined;
		if (options.cursor !== undefined) {
			const decoded = decodeSessionPageToken(options.cursor, "history");
			if (decoded.kind !== "history-page") {
				throw new SessionPaginationError(
					"cursor_invalid",
					"Session history cursor is invalid."
				);
			}
			cursor = decoded;
		}
		const handle = await projected.open(sessionId);
		const view =
			cursor === undefined ? await handle.atHead() : await handle.at(cursor);
		return withSessionCatalogLifecycleGate(logRoot, async () => {
			assertSessionHistoryWorkspaceBinding(sessionId, cursor);
			try {
				await checkDeletedMarker(sessionId);
			} catch (error) {
				if (cursor !== undefined && isCode(error, "session_deleted")) {
					throw new SessionPaginationError(
						"cursor_expired",
						"Session history cursor expired because the Session was deleted."
					);
				}
				throw error;
			}
			const page = await view.readHistoryPage({
				...(cursor === undefined ? {} : { cursor }),
				limit,
			});
			const nextCursor =
				page.hasMore && page.beforeSequence !== undefined
					? encodeSessionPageToken({
							...page.readPoint,
							beforeSequence: page.beforeSequence,
							kind: "history-page",
						})
					: undefined;
			return {
				compactions: page.compactions,
				...(nextCursor === undefined ? {} : { nextCursor }),
				readPoint: encodeSessionPageToken(page.readPoint),
				records: page.records,
				session: page.session,
			};
		});
	};

	// Session logs are append-only: a matching file identity and a size covering
	// the snapshot preserve its validated prefix; replacement or truncation misses.
	const getCachedSessionHistoryTreeSnapshot = async (
		logPath: string,
		sessionId: SessionId,
		cursor: SessionHistoryTreePageCursor
	): Promise<CachedSessionHistoryTreeSnapshot | undefined> => {
		if (cursor.sessionId !== sessionId) {
			return;
		}
		if (cursor.afterSequence > cursor.readPointSequence) {
			throw new SessionPaginationError(
				"cursor_expired",
				"Session history tree snapshot is no longer available."
			);
		}
		const key = sessionHistoryTreeSnapshotCacheKey(cursor);
		const cached = sessionHistoryTreeSnapshotCache.get(key);
		if (cached === undefined) {
			return;
		}
		try {
			const stats = await fs.stat(logPath);
			if (
				cached.logPath !== logPath ||
				cached.device !== stats.dev ||
				cached.inode !== stats.ino ||
				stats.size < cached.snapshotByteOffset ||
				(stats.size === cached.fileSize &&
					(stats.mtimeMs !== cached.mtimeMs ||
						stats.ctimeMs !== cached.ctimeMs))
			) {
				sessionHistoryTreeSnapshotCache.delete(key);
				return;
			}
			sessionHistoryTreeSnapshotCache.delete(key);
			sessionHistoryTreeSnapshotCache.set(key, cached);
			return cached;
		} catch {
			sessionHistoryTreeSnapshotCache.delete(key);
			return;
		}
	};

	const cacheSessionHistoryTreeSnapshot = async (
		logPath: string,
		snapshot: SessionHistoryTreeSnapshot,
		tree: Readonly<{
			activeLeafId: SessionHistoryEntryId | null;
			entries: readonly SessionHistoryTreeEntry[];
			historyGeneration: number;
		}>
	): Promise<void> => {
		try {
			const stats = await fs.stat(logPath);
			if (stats.size < snapshot.snapshotByteOffset) {
				return;
			}
			const key = sessionHistoryTreeSnapshotCacheKey(snapshot.readPoint);
			sessionHistoryTreeSnapshotCache.delete(key);
			sessionHistoryTreeSnapshotCache.set(key, {
				activeLeafId: tree.activeLeafId,
				historyGeneration: tree.historyGeneration,
				ctimeMs: stats.ctimeMs,
				device: stats.dev,
				entries: tree.entries,
				fileSize: stats.size,
				inode: stats.ino,
				logPath,
				mtimeMs: stats.mtimeMs,
				readPoint: snapshot.readPoint,
				snapshotByteOffset: snapshot.snapshotByteOffset,
			});
			while (
				sessionHistoryTreeSnapshotCache.size > MAX_CACHED_SESSION_HISTORY_TREES
			) {
				const oldestKey = sessionHistoryTreeSnapshotCache.keys().next().value;
				if (oldestKey === undefined) {
					break;
				}
				sessionHistoryTreeSnapshotCache.delete(oldestKey);
			}
		} catch {
			return;
		}
	};

	const readSessionHistoryTreePage = async (
		sessionId: SessionId,
		options: SessionPageOptions = {}
	): Promise<SessionHistoryTreePage> => {
		await projected.reconcileDeleted();
		const limit = parseSessionPageLimit(options.limit);
		let cursor: SessionHistoryTreePageCursor | undefined;
		if (options.cursor !== undefined) {
			const decoded = decodeSessionPageToken(options.cursor, "history-tree");
			if (decoded.kind !== "history-tree-page") {
				throw new SessionPaginationError(
					"cursor_invalid",
					"Session history tree cursor is invalid."
				);
			}
			cursor = decoded;
		}
		const handle = await projected.open(sessionId);
		const view =
			cursor === undefined
				? await handle.atHead()
				: await handle.at({
						kind: "history-tree-read-point",
						lastHash: cursor.lastHash,
						logId: cursor.logId,
						readPointSequence: cursor.readPointSequence,
						sessionId: cursor.sessionId,
						version: cursor.version,
					});
		if (
			cursor !== undefined &&
			cursor.afterSequence > cursor.readPointSequence
		) {
			throw new SessionPaginationError(
				"cursor_expired",
				"Session history tree snapshot is no longer available."
			);
		}
		if (cursor !== undefined) {
			await testObserver?.onSessionHistoryTreeReadPointValidated?.(sessionId);
		}
		return withSessionCatalogLifecycleGate(logRoot, async () => {
			assertSessionHistoryWorkspaceBinding(sessionId, cursor);
			try {
				await checkDeletedMarker(sessionId);
			} catch (error) {
				if (cursor !== undefined && isCode(error, "session_deleted")) {
					throw new SessionPaginationError(
						"cursor_expired",
						"Session history tree cursor expired because the Session was deleted."
					);
				}
				throw error;
			}
			const logPath = resolveSessionLogFilePath(
				await fs.realpath(logRoot),
				sessionId
			);
			if (cursor !== undefined) {
				const cached = await getCachedSessionHistoryTreeSnapshot(
					logPath,
					sessionId,
					cursor
				);
				if (cached !== undefined) {
					const page = pageSessionHistoryTree(
						cached,
						cached.readPoint,
						cursor.afterSequence,
						limit
					);
					view.assertCurrent();
					return page;
				}
			}
			const state = await view.readHistoryTreeLog();
			const snapshot = resolveSessionHistoryTreeSnapshot(
				state,
				sessionId,
				cursor,
				view.projectionId,
				view.generation
			);
			const tree = buildSessionHistoryTreeEntries(
				state,
				sessionId,
				snapshot.snapshotSequence
			);
			const page = pageSessionHistoryTree(
				tree,
				snapshot.readPoint,
				snapshot.afterSequence,
				limit
			);
			if (page.nextCursor !== undefined) {
				await cacheSessionHistoryTreeSnapshot(logPath, snapshot, tree);
			}
			view.assertCurrent();
			return page;
		});
	};

	const readPluginSessionHistoryPage = async (
		sessionId: SessionId,
		pluginId: string,
		options: SessionPageOptions = {}
	): Promise<PluginSessionHistoryPage> => {
		validatePluginSessionHistoryPluginId(pluginId);
		const page = await readSessionHistoryTreePage(sessionId, options);
		const selectedEntries = page.entries.filter(
			(entry) =>
				entry.kind === "plugin-entry" &&
				entry.pluginId === pluginId &&
				entry.selectedPath
		);
		if (selectedEntries.length === 0) {
			return {
				entries: [],
				...omitUndefined({ nextCursor: page.nextCursor }),
				readPoint: page.readPoint,
			};
		}
		const state = (await (await projected.open(sessionId)).atHeadState()).state;
		const envelopesByEntryId = new Map<string, SessionLogEnvelope>();
		for (const { envelope } of state.entries) {
			if (envelope.type === "plugin.entry-appended") {
				envelopesByEntryId.set(
					String(envelope.payload.historyEntryId),
					envelope
				);
			}
		}
		const entries: PluginSessionHistoryEntry[] = selectedEntries.map(
			(entry) => {
				if (entry.kind !== "plugin-entry") {
					throw new Error("Plugin history page contained a non-Plugin entry.");
				}
				const envelope = envelopesByEntryId.get(entry.id);
				if (
					envelope === undefined ||
					envelope.payload.pluginId !== pluginId ||
					envelope.payload.entryType !== entry.type
				) {
					throw new SessionLogError(
						"session_log_corrupt",
						sessionId,
						"Plugin history tree entry has no matching append event."
					);
				}
				return {
					createdAt: entry.createdAt,
					id: entry.id,
					parentEntryId: entry.parentEntryId,
					payload: copyPluginSessionHistoryPayload(envelope.payload.payload),
					sequence: entry.sequence,
					type: entry.type,
				};
			}
		);
		return {
			entries,
			...omitUndefined({ nextCursor: page.nextCursor }),
			readPoint: page.readPoint,
		};
	};
	const readSessionHistoryPath = async (
		sessionId: SessionId
	): Promise<SessionHistoryPath> => {
		await projected.reconcileDeleted();
		const handle = await projected.open(sessionId);
		const view = await handle.atHead();
		return await withSessionCatalogLifecycleGate(logRoot, async () => {
			assertSessionHistoryWorkspaceBinding(sessionId, undefined);
			await checkDeletedMarker(sessionId);
			const state = await view.readHistoryTreeLog();
			const tree = buildSessionHistoryTreeEntries(
				state,
				sessionId,
				state.nextSequence - 1
			);
			const entries = tree.entries.filter(({ selectedPath }) => selectedPath);
			const submissionUpdates = new Map(
				entries.flatMap((entry) =>
					entry.kind === "submission-status"
						? [
								[
									`${entry.recordId}\0${entry.messageId}\0${entry.submissionId}`,
									entry,
								],
							]
						: []
				)
			);
			const records = entries.flatMap((entry) =>
				entry.kind === "record"
					? [
							{
								...entry.record,
								messages: entry.record.messages.map((message) => {
									const submissionId = message.metadata?.submissionId;
									if (message.role !== "user" || submissionId === undefined) {
										return message;
									}
									const status = submissionUpdates.get(
										`${entry.recordId}\0${message.id}\0${submissionId}`
									);
									return status === undefined
										? message
										: withSubmissionStatus(message, {
												failure: status.failure,
												status: status.status,
												submissionId: toSubmissionId(status.submissionId),
											});
								}),
							},
						]
					: []
			);
			const compactionIds = new Set(
				entries.flatMap((entry) =>
					entry.kind === "compaction" ? [entry.compactionId] : []
				)
			);
			const contextEditOperationIds = new Set(
				entries.flatMap((entry) =>
					entry.kind === "context-edit" ? [entry.operationId] : []
				)
			);
			const [allCompactions, allContextEdits] = await Promise.all([
				view.getCompactions(),
				view.getSessionContextEdits(),
			]);
			let model = state.entries.find(
				({ envelope }) => envelope.type === "session.created"
			)?.envelope.payload.model as ProviderModelSelection | undefined;
			let thinkingLevel = state.entries.find(
				({ envelope }) => envelope.type === "session.created"
			)?.envelope.payload.thinkingLevel as ThinkingLevel | undefined;
			for (const entry of entries) {
				if (entry.kind !== "record") {
					continue;
				}
				model = entry.sessionModel ?? model;
				thinkingLevel = entry.sessionThinkingLevel ?? thinkingLevel;
			}
			return {
				activeLeafId: tree.activeLeafId,
				compactions: allCompactions.filter(({ id }) => compactionIds.has(id)),
				contextEdits: allContextEdits.filter(({ operationId }) =>
					contextEditOperationIds.has(operationId)
				),
				entries,
				historyGeneration: tree.historyGeneration,
				model,
				records,
				thinkingLevel,
			};
		});
	};

	const runForkSession = async (
		sourceSessionId: SessionId,
		checkpoint: SessionForkCheckpoint,
		operationId: string,
		sourceWriterAlreadyHeld: boolean
	): Promise<SessionForkResult> => {
		if (!isValidSessionLogIdentifier(operationId)) {
			throw new SessionForkError(
				"session_operation_conflict",
				"Session fork operation ID is invalid.",
				sourceSessionId,
				operationId
			);
		}
		const sourceKey = await lockKey(logRoot, sourceSessionId);
		if (heldWriterKeys.has(sourceKey) !== sourceWriterAlreadyHeld) {
			throw new SessionForkError(
				"session_busy",
				sourceWriterAlreadyHeld
					? "Session Host does not hold the source writer."
					: "Session cannot be forked while its Session Host owns the writer.",
				sourceSessionId,
				operationId
			);
		}
		const operationDigest = sessionLogOperationDigest("session.forked", {
			checkpointRecordId: checkpoint.recordId,
			sourceSessionId,
		});
		return sessionLog.withForkQueue(sourceSessionId, operationId, async () => {
			const existingIntent = await withSessionCatalogLifecycleGate(
				logRoot,
				async () => {
					const existing = await sessionLog.readForkIntent(
						operationId,
						sourceSessionId
					);
					if (
						existing !== undefined &&
						(existing.sourceSessionId !== sourceSessionId ||
							existing.checkpointRecordId !== checkpoint.recordId ||
							existing.operationDigest !== operationDigest)
					) {
						throw new SessionForkError(
							"session_operation_conflict",
							"Session fork operation ID was reused for a different source or checkpoint.",
							sourceSessionId,
							operationId
						);
					}
					return existing;
				}
			);
			let operationIntent = existingIntent;
			let targetSessionId = toSessionId(
				operationIntent?.targetSessionId ?? randomUUIDv7()
			);
			const forkOperationLogId = `fork-${operationIdFileStem(operationId).slice(0, 40)}`;
			let targetLogPath = resolveSessionLogFilePath(
				await fs.realpath(logRoot),
				targetSessionId
			);
			const reconcilePublishedForkCreation = async (
				createdEntry: SessionLogEntry,
				publishedBytes: Uint8Array
			): Promise<void> => {
				const createdOperationId = `create-${targetSessionId}`;
				const createdIntent: SessionWriteIntent &
					Readonly<{ timestamp: string }> = {
					expectedOffset: 0,
					operationDigest: creationDigest(createdEntry.envelope.payload),
					operationId: createdOperationId,
					sequence: 1,
					sessionId: targetSessionId,
					timestamp: createdEntry.envelope.timestamp,
					type: "session.created",
					workspaceId: projection.workspaceId,
				};
				const pendingIntent = await readSessionWriteIntent(
					logRoot,
					targetSessionId,
					fileIo
				);
				if (pendingIntent !== undefined) {
					assertSameSessionWriteIntent(
						pendingIntent,
						createdIntent,
						targetSessionId
					);
				}
				try {
					await syncAndVerifyLogPrefix(
						targetLogPath,
						publishedBytes,
						targetSessionId,
						fileIo
					);
					await ensureDurableReceipt(
						logRoot,
						targetSessionId,
						createdEntry,
						fileIo
					);
					if (pendingIntent !== undefined) {
						await sessionLog.clearWriteIntent(createdIntent);
					}
				} catch (error) {
					throw indeterminateLogWriteError(
						targetSessionId,
						createdIntent,
						error
					);
				}
			};
			const publishedForkProjectionReady = async (): Promise<boolean> => {
				try {
					await (await projected.open(targetSessionId)).atHead();
					return true;
				} catch (error) {
					if (!isCode(error, "session_projection_blocked")) {
						throw error;
					}
					return false;
				}
			};
			const returnPublishedFork = async (
				state: SessionLogState,
				publishedBytes: Uint8Array
			): Promise<SessionForkResult> => {
				const { createdEntry, forked, forkedEntry } =
					requirePublishedForkEntries(
						state,
						sourceSessionId,
						checkpoint.recordId,
						operationId,
						forkOperationLogId
					);
				await reconcilePublishedForkCreation(createdEntry, publishedBytes);
				await checkDeletedMarker(targetSessionId);
				if (projection.isBoundToAnotherWorkspace(targetSessionId)) {
					throw new SessionForkError(
						"session_operation_conflict",
						"Published fork belongs to another Workspace.",
						sourceSessionId,
						operationId
					);
				}
				if (!projection.isBoundToWorkspace(targetSessionId)) {
					await withSessionCatalogLifecycleGate(logRoot, async () => {
						await checkDeletedMarker(targetSessionId);
						projection.bindSessionToWorkspace(targetSessionId);
					});
				}
				const projectionReady = await publishedForkProjectionReady();
				return {
					created: false,
					id: targetSessionId,
					checkpoint: {
						recordId: checkpoint.recordId,
						sequence: forked.sourceSequence,
						turnId: toAgentTurnId(forked.sourceTurnId),
					},
					writeOutcome: toForkReceipt(
						forkedEntry,
						operationId,
						projectionReady ? "ready" : "blocked"
					),
				};
			};
			if (operationIntent !== undefined) {
				const existingTarget = await readExistingSessionLog(
					targetLogPath,
					targetSessionId
				);
				if (existingTarget !== undefined) {
					return returnPublishedFork(
						existingTarget.state,
						existingTarget.bytes
					);
				}
			}

			// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the held source writer spans cut validation, prefix remapping, and staged publication so no source mutation can invalidate the durable fork boundary
			const forkWithSourceWriter = async (): Promise<SessionForkResult> => {
				const currentIntent = await withSessionCatalogLifecycleGate(
					logRoot,
					() => readSessionForkIntent(logRoot, operationId, sourceSessionId)
				);
				if (
					currentIntent !== undefined &&
					(currentIntent.sourceSessionId !== sourceSessionId ||
						currentIntent.checkpointRecordId !== checkpoint.recordId ||
						currentIntent.operationDigest !== operationDigest)
				) {
					throw new SessionForkError(
						"session_operation_conflict",
						"Session fork operation ID was reused for a different source or checkpoint.",
						sourceSessionId,
						operationId
					);
				}
				operationIntent = currentIntent;
				if (currentIntent !== undefined) {
					targetSessionId = toSessionId(currentIntent.targetSessionId);
					targetLogPath = resolveSessionLogFilePath(
						await fs.realpath(logRoot),
						targetSessionId
					);
					const publishedTarget = await readExistingSessionLog(
						targetLogPath,
						targetSessionId
					);
					if (publishedTarget !== undefined) {
						return returnPublishedFork(
							publishedTarget.state,
							publishedTarget.bytes
						);
					}
				}
				await projected.open(sourceSessionId);
				await assertSessionWritable(sourceSessionId);
				const sourceState = (
					await (await projected.open(sourceSessionId)).atHeadState()
				).state;
				const checkpointEntry = sourceState.entries.find(
					(entry) =>
						recordFromSessionLogEntry(entry)?.id === checkpoint.recordId
				);
				if (checkpointEntry === undefined) {
					throw new SessionForkError(
						"session_checkpoint_invalid",
						"Checkpoint Record was not found in the source Session.",
						sourceSessionId,
						operationId
					);
				}
				const checkpointHistoryEntryId =
					historyEntryIdFromSessionLogEntry(checkpointEntry);
				if (checkpointHistoryEntryId === undefined) {
					throw new SessionForkError(
						"session_checkpoint_invalid",
						"Checkpoint Record has no history entry in the source Session.",
						sourceSessionId,
						operationId
					);
				}
				const checkpointAssessment = assessSessionForkCheckpoint(
					sessionRecordsOnHistoryPath(
						sourceState,
						sourceSessionId,
						checkpointHistoryEntryId
					),
					checkpoint.recordId
				);
				if (checkpointAssessment.kind === "invalid") {
					throw new SessionForkError(
						"session_checkpoint_invalid",
						checkpointAssessment.reason,
						sourceSessionId,
						operationId
					);
				}
				const checkpointRecord = checkpointAssessment.record;
				const pendingTargetIntent = await readSessionWriteIntent(
					logRoot,
					targetSessionId,
					fileIo
				);
				const createdAt =
					pendingTargetIntent?.type === "session.created" &&
					pendingTargetIntent.timestamp !== undefined
						? pendingTargetIntent.timestamp
						: new Date().toISOString();
				const { logBytes, state: targetState } = deriveSessionLog({
					createdAt,
					pathEndEntryId: checkpointHistoryEntryId,
					provenanceOperationId: forkOperationLogId,
					source: sourceState,
					sourceSessionId,
					targetSessionId,
					throughSequence: checkpointEntry.envelope.sequence,
				});
				const createdEntry = targetState.entries[1];
				if (createdEntry === undefined) {
					throw new SessionForkError(
						"session_checkpoint_invalid",
						"Staged fork is missing its creation checkpoint.",
						sourceSessionId,
						operationId
					);
				}
				const createdIntent: SessionWriteIntent &
					Readonly<{ timestamp: string }> = {
					expectedOffset: 0,
					operationDigest: creationDigest(createdEntry.envelope.payload),
					operationId: createdEntry.envelope.operationId,
					sequence: 1,
					sessionId: targetSessionId,
					timestamp: createdAt,
					type: "session.created",
					workspaceId: projection.workspaceId,
				};
				if (pendingTargetIntent !== undefined) {
					assertSameSessionWriteIntent(
						pendingTargetIntent,
						createdIntent,
						targetSessionId
					);
				}
				const canonicalRoot = await fs.realpath(logRoot);
				const forkIntentCandidate: SessionForkIntent = {
					checkpointRecordId: checkpoint.recordId,
					operationDigest,
					operationId,
					sourceSessionId,
					targetSessionId,
					version: 1,
				};
				let forkIntentCreated = false;
				let publicationAttempted = false;
				let published = false;
				let staged: StagedSessionLog | undefined;
				try {
					let durableForkIntent = operationIntent;
					if (durableForkIntent === undefined) {
						durableForkIntent = await withSessionCatalogLifecycleGate(
							canonicalRoot,
							async () => {
								const existing = await sessionLog.readForkIntent(
									operationId,
									sourceSessionId
								);
								if (
									existing !== undefined &&
									(existing.sourceSessionId !== sourceSessionId ||
										existing.checkpointRecordId !== checkpoint.recordId ||
										existing.operationDigest !== operationDigest ||
										existing.targetSessionId !== targetSessionId)
								) {
									throw new SessionForkError(
										"session_operation_conflict",
										"Session fork operation ID was reused for a different source or checkpoint.",
										sourceSessionId,
										operationId
									);
								}
								if (existing !== undefined) {
									return existing;
								}
								forkIntentCreated = true;
								const created = await sessionLog.writeForkIntent(
									forkIntentCandidate,
									sourceSessionId
								);
								if (!Bun.deepEquals(created, forkIntentCandidate, true)) {
									throw new SessionForkError(
										"session_operation_conflict",
										"Session fork operation ID was reused for a different source or checkpoint.",
										sourceSessionId,
										operationId
									);
								}
								return created;
							}
						);
					}
					if (durableForkIntent.targetSessionId !== targetSessionId) {
						throw new SessionForkError(
							"session_operation_conflict",
							"Session fork operation ID was reused for a different target.",
							sourceSessionId,
							operationId
						);
					}
					const stagedLog = await stageSessionLog(
						canonicalRoot,
						targetSessionId,
						createdEntry.envelope.operationId,
						logBytes,
						fileIo
					);
					staged = stagedLog;
					await sessionLog.writeIntent(createdIntent);
					await withSessionCatalogLifecycleGate(canonicalRoot, async () => {
						await checkDeletedMarker(targetSessionId);
						if (projection.isBoundToAnotherWorkspace(targetSessionId)) {
							throw new SessionForkError(
								"session_operation_conflict",
								"Fork target belongs to another Workspace.",
								sourceSessionId,
								operationId
							);
						}
						publicationAttempted = true;
						await sessionLog.publishStaged(stagedLog, targetLogPath, () => {
							published = true;
						});
						projection.bindSessionToWorkspace(targetSessionId);
					});
					const publishedLog = await readLog(targetLogPath, targetSessionId);
					await syncAndVerifyLogPrefix(
						targetLogPath,
						publishedLog.bytes,
						targetSessionId,
						fileIo
					);
					try {
						await ensureDurableReceipt(
							logRoot,
							targetSessionId,
							createdEntry,
							fileIo
						);
						await sessionLog.clearWriteIntent(createdIntent);
					} catch (error) {
						throw indeterminateLogWriteError(
							targetSessionId,
							createdIntent,
							error
						);
					}
					let projectionReady = true;
					try {
						projection.projectEntries(
							targetSessionId,
							publishedLog.state.entries,
							publishedLog.state,
							projection.getCursor(targetSessionId)
						);
					} catch {
						projectionReady = sessionProjectionMatchesState(
							projection.getCursor(targetSessionId),
							publishedLog.state,
							projection.getMaintenanceState().generation
						);
					}
					const forkedEntry = publishedLog.state.entries.find(
						({ envelope }) =>
							envelope.type === "session.forked" &&
							envelope.operationId === forkOperationLogId
					);
					if (forkedEntry?.envelope.type !== "session.forked") {
						throw new SessionLogError(
							"session_log_corrupt",
							targetSessionId,
							"Published fork is missing its provenance checkpoint.",
							{ operationId }
						);
					}
					return {
						created: true,
						id: targetSessionId,
						checkpoint: {
							recordId: checkpointRecord.id,
							sequence: checkpointEntry.envelope.sequence,
							turnId: checkpointRecord.turnId,
						},
						writeOutcome: toForkReceipt(
							forkedEntry,
							operationId,
							projectionReady ? "ready" : "blocked"
						),
					};
				} catch (error) {
					if (published) {
						if (
							error instanceof SessionLogError &&
							error.code === "session_operation_conflict"
						) {
							throw error;
						}
						throw indeterminateLogWriteError(
							targetSessionId,
							createdIntent,
							error
						);
					}
					if (forkIntentCreated && !publicationAttempted) {
						try {
							await sessionLog.clearWriteIntent(createdIntent);
							await withSessionCatalogLifecycleGate(canonicalRoot, () =>
								clearSessionForkIntent(
									logRoot,
									forkIntentCandidate,
									sourceSessionId,
									fileIo
								)
							);
						} catch (cleanupError) {
							throw new SessionLogError(
								"session_log_write_indeterminate",
								targetSessionId,
								"Fork failed before publication, but its operation intent could not be cleared.",
								{ cause: cleanupError, operationId }
							);
						}
					}
					throw error;
				} finally {
					if (staged !== undefined) {
						await fs
							.rm(staged.filePath, { force: true })
							.catch(() => undefined);
					}
				}
			};
			return sourceWriterAlreadyHeld
				? await forkWithSourceWriter()
				: await withTemporaryWriter(sourceSessionId, forkWithSourceWriter);
		});
	};
	const forkSession: SessionLifecycle["forkSession"] = (
		sourceSessionId,
		checkpoint,
		operationId
	) => runForkSession(sourceSessionId, checkpoint, operationId, false);
	const forkSessionWithHeldWriter: SessionLifecycle["forkSessionWithHeldWriter"] =
		(sourceSessionId, checkpoint, operationId) =>
			runForkSession(sourceSessionId, checkpoint, operationId, true);

	const getSessionForkProvenance: SessionLifecycle["getSessionForkProvenance"] =
		async (sessionId) => {
			await (await projected.open(sessionId)).atHead();
			return withSessionCatalogLifecycleGate(logRoot, async () => {
				await checkDeletedMarker(sessionId);
				const { state } = await readLog(
					resolveSessionLogFilePath(await fs.realpath(logRoot), sessionId),
					sessionId
				);
				const forkEntry = state.entries.find(
					({ envelope }) => envelope.type === "session.forked"
				);
				if (forkEntry?.envelope.type !== "session.forked") {
					return;
				}
				const provenance = toSessionForkProvenance(forkEntry.envelope.payload);
				if (!projection.isBoundToWorkspace(provenance.sourceSessionId)) {
					return { ...provenance, sourceAvailability: "unavailable" };
				}
				try {
					await checkDeletedMarker(provenance.sourceSessionId);
					const sourceLog = await sessionLog.readWithRetry(
						provenance.sourceSessionId
					);
					return {
						...provenance,
						sourceAvailability:
							sourceLog.state.logId === provenance.sourceLogId
								? "available"
								: "unavailable",
					};
				} catch {
					return { ...provenance, sourceAvailability: "unavailable" };
				}
			});
		};
	const getOrCreateSessionForkActionId: SessionLifecycle["getOrCreateSessionForkActionId"] =
		async (sourceSessionId, checkpoint) =>
			withSessionCatalogLifecycleGate(logRoot, async () => {
				const existing = await sessionLog.readForkAction(
					sourceSessionId,
					checkpoint
				);
				if (existing !== undefined) {
					return existing.operationId;
				}
				const candidate: SessionForkAction = {
					checkpointRecordId: checkpoint.recordId,
					operationId: `ui-fork-${randomUUIDv7()}`,
					sourceSessionId,
					version: 1,
				};
				const created = await sessionLog.writeForkAction(candidate, checkpoint);
				if (
					created.sourceSessionId !== sourceSessionId ||
					created.checkpointRecordId !== checkpoint.recordId
				) {
					throw new SessionForkError(
						"session_operation_conflict",
						"Session fork action identity conflicts with its source checkpoint.",
						sourceSessionId,
						created.operationId
					);
				}
				return created.operationId;
			});
	const completeSessionForkAction: SessionLifecycle["completeSessionForkAction"] =
		(sourceSessionId, checkpoint, operationId) =>
			withSessionCatalogLifecycleGate(logRoot, () =>
				clearSessionForkAction(
					logRoot,
					sourceSessionId,
					checkpoint,
					operationId,
					fileIo
				)
			);

	const getSessionStatistics: SessionCatalog["getSessionStatistics"] = async (
		sessionId,
		options: SessionStatisticsOptions = {}
	): Promise<SessionStatistics> => {
		const requestedReadPoint =
			options.readPoint === undefined
				? undefined
				: decodeSessionHistoryReadPointToken(options.readPoint);
		const handle = await projected.open(sessionId);
		const view =
			requestedReadPoint === undefined
				? await handle.atHead()
				: await handle.at(requestedReadPoint);
		return withSessionCatalogLifecycleGate(logRoot, async () => {
			assertSessionStatisticsWorkspaceBinding(
				sessionId,
				requestedReadPoint !== undefined
			);
			try {
				await checkDeletedMarker(sessionId);
			} catch (error) {
				if (
					requestedReadPoint !== undefined &&
					isCode(error, "session_deleted")
				) {
					throw new SessionPaginationError(
						"cursor_expired",
						"Session statistics read point expired because the Session was deleted."
					);
				}
				throw error;
			}
			const statisticsProjection = await view.readStatistics(
				requestedReadPoint,
				options.turnId
			);
			const forkProvenance =
				statisticsProjection.forkProvenance === undefined
					? undefined
					: toSessionForkProvenance(statisticsProjection.forkProvenance);
			const state = await view.readSessionLog();
			const historyTree = buildSessionHistoryTreeEntries(
				state,
				sessionId,
				statisticsProjection.readPoint.readPointSequence
			);
			const selectedPath: SessionStatisticsHistoryPath = {
				compactionIds: new Set(
					historyTree.entries.flatMap((entry) =>
						entry.kind === "compaction" && entry.selectedPath
							? [String(entry.compactionId)]
							: []
					)
				),
				recordIds: new Set(
					historyTree.entries.flatMap((entry) =>
						entry.kind === "record" && entry.selectedPath
							? [String(entry.recordId)]
							: []
					)
				),
			};
			return buildSessionStatistics({
				compactions: statisticsProjection.compactions,
				inheritedCompactionIds: new Set(
					forkProvenance?.inheritedCompactionIds.map(String) ?? []
				),
				inheritedRecordIds: new Set(
					forkProvenance?.inheritedRecordIds.map(String) ?? []
				),
				inheritedUsage: forkProvenance?.inheritedUsage,
				readPoint: encodeSessionPageToken(statisticsProjection.readPoint),
				records: statisticsProjection.records,
				selectedPath,
				sessionId,
				summary: statisticsProjection.summary,
				...(options.turnId === undefined ? {} : { turnId: options.turnId }),
				usageEntries: statisticsProjection.usageEntries,
			});
		});
	};

	const reconcileDeletedSession = async (
		sessionId: SessionId
	): Promise<SessionCatalogIssue | undefined> => {
		const outcome = await deleteSession(sessionId);
		if (outcome.kind === "committed" && outcome.projection === "ready") {
			return;
		}
		if (outcome.kind === "cleanup-pending") {
			return catalogIssue(
				sessionId,
				Object.assign(new Error(outcome.message), { code: outcome.code })
			);
		}
		const failure =
			outcome.kind === "committed"
				? {
						code: "session_projection_blocked",
						message: "Deleted Session cleanup could not update the projection.",
					}
				: outcome.error;
		return catalogIssue(
			sessionId,
			Object.assign(new Error(failure.message), { code: failure.code })
		);
	};

	const reconcileDeletedSessionIds = async (
		sessionIds: ReadonlySet<SessionId>
	): Promise<SessionCatalogIssue[]> => {
		const issues: SessionCatalogIssue[] = [];
		for (const sessionId of [...sessionIds].sort()) {
			const issue = await reconcileDeletedSession(sessionId);
			if (issue !== undefined) {
				issues.push(issue);
			}
		}
		return issues;
	};

	const reconcileDeletedSessions = async (): Promise<SessionCatalogIssue[]> => {
		const deletedSessionIds = new Set(
			(await findDeletedMarkerSessionIds()).filter((sessionId) =>
				projection.isBoundToWorkspace(sessionId)
			)
		);
		for (const sessionId of await findPendingDeletionIntentSessionIds()) {
			deletedSessionIds.add(sessionId);
		}
		return reconcileDeletedSessionIds(deletedSessionIds);
	};

	const reconcileDeletedSessionsForRebuild = async (): Promise<
		SessionCatalogIssue[]
	> => {
		const deletedSessionIds = new Set(await findDeletedMarkerSessionIds());
		for (const sessionId of await findPendingDeletionIntentSessionIds()) {
			deletedSessionIds.add(sessionId);
		}
		return reconcileDeletedSessionIds(deletedSessionIds);
	};

	const reconcileDeletedSessionIfNeeded = async (
		sessionId: SessionId
	): Promise<void> => {
		if (!projection.isBoundToWorkspace(sessionId)) {
			return;
		}
		const marker = await sessionLog.readDeletedMarker(sessionId);
		const pendingIntent = await sessionLog.readWriteIntent(sessionId);
		if (marker === undefined && pendingIntent?.type !== "session.deleted") {
			return;
		}
		const issue = await reconcileDeletedSession(sessionId);
		if (issue !== undefined) {
			throw Object.assign(new Error(issue.message), {
				code: issue.code,
				sessionId,
			});
		}
	};

	const acquireRebuildWriters = async (
		sessionIds: readonly SessionId[]
	): Promise<{
		failure?: Readonly<{ error: unknown; sessionId: SessionId }>;
		writers: SessionWriterLock[];
	}> => {
		const writers: SessionWriterLock[] = [];
		let currentSessionId: SessionId | undefined;
		try {
			for (const sessionId of sessionIds) {
				currentSessionId = sessionId;
				const key = await lockKey(logRoot, sessionId);
				if (heldWriterKeys.has(key)) {
					continue;
				}
				writers.push(await acquireSessionWriterLock(logRoot, sessionId));
			}
		} catch (error) {
			for (const writer of writers.reverse()) {
				await writer.release();
			}
			if (currentSessionId === undefined) {
				throw error;
			}
			return { failure: { error, sessionId: currentSessionId }, writers: [] };
		}
		return { writers };
	};

	const releaseRebuildWriters = async (
		writers: readonly SessionWriterLock[]
	): Promise<void> => {
		for (const writer of [...writers].reverse()) {
			await writer.release();
		}
	};

	const projectRebuildSession = async (sessionId: SessionId): Promise<void> => {
		const root = await fs.realpath(logRoot);
		const logPath = resolveSessionLogFilePath(root, sessionId);
		const { bytes, state } = await sessionLog.readWithRetry(sessionId);
		if (
			state.entries.some(({ envelope }) => envelope.type === "session.deleted")
		) {
			throw new SessionLogError(
				"session_deleted",
				sessionId,
				"Session deletion must be reconciled before projection rebuild."
			);
		}
		await sessionLog.syncPrefix(logPath, bytes, sessionId);
		await sessionLog.reconcileVisibleWriteIntent(
			sessionId,
			logPath,
			bytes,
			state,
			projection.workspaceId
		);
		const cursor = projection.getCursor(sessionId);
		projection.projectEntries(
			sessionId,
			state.entries,
			state,
			cursor,
			"maintenance"
		);
		if (
			!sessionProjectionMatchesState(
				projection.getCursor(sessionId),
				state,
				projection.getMaintenanceState().generation
			)
		) {
			throw new SessionLogError(
				"session_projection_blocked",
				sessionId,
				"SQLite projection did not reach the committed Session log head."
			);
		}
		await releaseReconciledAttachmentLeases(sessionId, state);
		const creationLease = pendingCreationAttachmentLeases.get(sessionId);
		if (
			creationLease !== undefined &&
			state.entries.some(
				({ envelope }) =>
					envelope.operationId === `create-${sessionId}` &&
					envelope.type === "session.created"
			)
		) {
			await releasePendingCreationAttachmentLease(sessionId, creationLease);
		}
	};

	const rebuildProjection: SessionLifecycle["rebuildProjection"] = (
		scope,
		gate
	) =>
		rebuildSessionJsonlProjection(
			{
				acquireWriters: acquireRebuildWriters,
				beginRebuild: projection.beginRebuild,
				completeRebuild: projection.completeRebuild,
				getGeneration: () => projection.getMaintenanceState().generation,
				getMaintenanceState: projection.getMaintenanceState,
				listProjectedSessionIds: async () => projection.listSessionIds(),
				projectSession: projectRebuildSession,
				readCatalogSnapshot,
				reconcileDeletedSessions: reconcileDeletedSessionsForRebuild,
				releaseWriters: releaseRebuildWriters,
				withAppendQueues,
				withCatalogLifecycleGate: (operation) =>
					withSessionCatalogLifecycleGate(logRoot, operation),
			},
			scope,
			gate
		);

	const receiptForSessionSubmission = async (
		sessionId: SessionId,
		submissionId: SubmissionId,
		state: SessionLogState
	): Promise<SessionSubmissionRecordReceipt | undefined> => {
		const match = findSessionSubmissionRecord(
			state.entries,
			sessionId,
			submissionId
		);
		if (match === undefined) {
			const unresolvedIntent = await sessionLog.readWriteIntent(sessionId);
			if (
				unresolvedIntent !== undefined &&
				!state.entries.some(
					({ envelope }) =>
						envelope.operationId === unresolvedIntent.operationId
				)
			) {
				throw new SessionLogError(
					"session_log_write_indeterminate",
					sessionId,
					"Session write must be reconciled before SDK delivery can proceed.",
					{
						offset: unresolvedIntent.expectedOffset,
						operationId: unresolvedIntent.operationId,
						sequence: unresolvedIntent.sequence,
					}
				);
			}
			return;
		}
		let projectionStatus: SessionWriteReceipt["projection"] = "blocked";
		try {
			if (
				sessionProjectionMatchesState(
					projection.getCursor(sessionId),
					state,
					projection.getMaintenanceState().generation
				)
			) {
				projectionStatus = "ready";
			}
		} catch {
			// The Session log remains authoritative when the SQLite cursor is unreadable.
		}
		try {
			await sessionLog.ensureReceipt(sessionId, match.entry);
		} catch (error) {
			if (
				error instanceof SessionLogError &&
				error.code === "session_operation_conflict"
			) {
				throw error;
			}
			projectionStatus = "blocked";
		}
		return {
			message: match.message,
			recordId: match.recordId,
			writeOutcome: toReceipt(match.entry, projectionStatus),
		};
	};

	const findSessionRecordBySubmissionId = async (
		sessionId: SessionId,
		submissionId: SubmissionId
	): Promise<SessionSubmissionRecordReceipt | undefined> => {
		await reconcileDeletedSessionIfNeeded(sessionId);
		return await withTemporaryWriter(sessionId, async () => {
			await projected.open(sessionId);
			await checkDeletedMarker(sessionId);
			const logPath = resolveSessionLogFilePath(
				await fs.realpath(logRoot),
				sessionId
			);
			const { bytes, state } = await sessionLog.readWithRetry(sessionId);
			await sessionLog.syncPrefix(logPath, bytes, sessionId);
			try {
				await sessionLog.reconcileVisibleWriteIntent(
					sessionId,
					logPath,
					bytes,
					state,
					projection.workspaceId
				);
			} catch (error) {
				if (
					!(
						error instanceof SessionWriteOutcomeError &&
						error.outcome.kind === "committed"
					)
				) {
					throw error;
				}
			}
			return receiptForSessionSubmission(sessionId, submissionId, state);
		});
	};

	const collectAttachments = async (
		safetyWindowMs = 60_000
	): Promise<AttachmentMaintenanceReport> => {
		const catalog = await listSessionCatalog(false);
		if (catalog.issues.length > 0) {
			throw new Error(
				"Attachment collection is blocked while authoritative Session logs are unavailable."
			);
		}
		return await attachmentStore.collect({
			liveAttachmentIds: attachmentStore.readAdditionalLiveAttachmentIds,
			safetyWindowMs,
		});
	};

	return {
		acquireSessionWriter: acquireWriter,
		annotateMessagesForDisplay: attachmentStore.annotateMessagesForDisplay,
		appendCompaction,
		appendContextEdit,
		appendPluginSessionHistoryEntry,
		collectAttachments,
		commitSessionRecord,
		completeSessionForkAction,
		confirmSessionImportActivation,
		createEmptySession,
		createSession,
		createSessionUsageEntry,
		createSessionWithExternalizedMessage,
		deleteSession,
		externalizeAttachments: attachmentStore.externalizeMessagesWithLease,
		...(projectionStore.fileObservationStore === undefined
			? {}
			: { fileObservationStore: projectionStore.fileObservationStore }),
		findSessionRecordBySubmissionId,
		forkSession,
		forkSessionWithHeldWriter,
		getCompactionMetadata: attachmentStore.getCompactionMetadata,
		getCompactions: async (sessionId) =>
			await readThroughHandle(
				sessionId,
				(view) => view.getCompactions(),
				async () => []
			),
		getEditMode: async (sessionId) =>
			await readThroughHandle(
				sessionId,
				(view) => view.getEditMode(),
				async () => {
					if (!projection.isBoundToWorkspace(sessionId)) {
						throw new Error("Session is not bound to this workspace.");
					}
					return "hashline" as const;
				}
			),
		getLatestCompaction: async (sessionId) =>
			await readThroughHandle(
				sessionId,
				(view) => view.getLatestCompaction(),
				async () => null
			),
		getOrCreateSessionForkActionId,
		getPluginSessionState,
		getSession: async (sessionId) =>
			await readThroughHandle(
				sessionId,
				(view) => view.getSession(),
				async () => {
					const existing = (await projected.listSessions()).find(
						(session) => session.id === sessionId
					);
					if (existing === undefined) {
						throw new Error("Session not found");
					}
					return existing;
				}
			),
		getSessionForkProvenance,
		getSessionStatistics,
		hasSessionHistoryEntry,
		hydrateAttachments: attachmentStore.hydrateMessages,
		isSessionImportActivationPending,
		isSessionImported,
		listRecentModelSelections,
		listSessionCatalog,
		listSessionRecords: async (sessionId) =>
			await readThroughHandle(
				sessionId,
				(view) => view.listSessionRecords(),
				async () => []
			),
		listSessions,
		listSessionsPage,
		listSessionUsageEntries: async (sessionId) =>
			await readThroughHandle(
				sessionId,
				(view) => view.listSessionUsageEntries(),
				async () => []
			),
		mutatePluginSessionState,
		navigateSessionHistory,
		readPluginSessionHistoryPage,
		readSessionHistoryPage,
		readSessionHistoryPath,
		readSessionHistoryTreePage,
		rebuildProjection,
		releaseAttachments: async (attachmentIds) => {
			await attachmentStore.release(attachmentIds);
		},
		resetSessionData,
		resolveAttachmentReference: async (reference, signal) =>
			await attachmentStore.resolve(reference, signal),
		retainAttachments: async (attachmentIds) => {
			await attachmentStore.retain(attachmentIds);
		},
		setEditMode,
		updateSession,
		updateSessionSubmission,
		withSessionBundleExport,
		withSessionBundleImport: importSessionBundle,
	};
};
