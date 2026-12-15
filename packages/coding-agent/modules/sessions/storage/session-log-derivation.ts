import {
	type AgentTurnId,
	type ModelStepId,
	type SessionMessageId,
	type SessionRecord,
	type SessionRecordId,
	type SessionSubmissionStatus,
	type SubmissionId,
	toAgentTurnId,
	toModelStepId,
	toSessionMessageId,
	toSessionRecordId,
	toSubmissionId,
} from "@wincode/agent-core";
import { omitUndefined } from "@wincode/utils";
import { randomUUIDv7 } from "bun";
import {
	normalizeProviderModelSelection,
	type ProviderModelSelection,
	providerModelSelectionForProviderModel,
} from "@/modules/providers/provider-model-selection";
import {
	type CompactionId,
	type SessionHistoryEntryId,
	type SessionId,
	toCompactionId,
	toSessionHistoryEntryId,
	toSessionUsageEntryId,
} from "@/shared/identifiers";
import {
	FAILED_ATTEMPT_CONTEXT_EDIT_OPERATION_PREFIX,
	isFailedAttemptContextEdit,
} from "../context-edits";
import { assessSessionForkCheckpoint } from "../session-fork-checkpoint-validation";
import type { SessionUsageContribution } from "../usage/session-statistics";
import {
	createSessionLogEvent,
	createSessionLogHeader,
	decodeSessionLog,
	encodeSessionLogLine,
	isSessionHistoryEntryEventType,
	parseSessionCompactionPayload,
	parseSessionContextEditPayload,
	parseSessionSubmissionStatusPayload,
	recordFromSessionLogEntry,
	type SessionBundleBranchProvenance,
	type SessionCompactionPayload,
	type SessionForkedPayload,
	type SessionHistoryEntryEventType,
	type SessionLogEntry,
	SessionLogError,
	type SessionLogEventType,
	type SessionLogState,
	sessionHistoryEntryIdForOperation,
	sessionHistoryEntryIdForRecord,
	sessionHistoryPathToEntryFromLog,
	toSessionForkProvenance,
} from "./session-jsonl-codec";
import type { SessionForkSubmissionProvenance } from "./session-lifecycle";

export type SessionLogDerivationInput = Readonly<{
	/** Recorded on the derived creation checkpoint for a branch-scoped bundle. */
	bundleProvenance?: SessionBundleBranchProvenance;
	/** Creation time of the derived Session; a retry must pass the same value. */
	createdAt: string;
	/** Where the copied path ends, or null for a path that holds no entries. */
	pathEndEntryId: SessionHistoryEntryId | null;
	/** Operation ID of the derived log's provenance checkpoint. */
	provenanceOperationId: string;
	source: SessionLogState;
	sourceSessionId: SessionId;
	targetSessionId: SessionId;
	/** Last source sequence from which metadata and usage are inherited. */
	throughSequence: number;
}>;

export type DerivedSessionLog = Readonly<{
	logBytes: Uint8Array;
	state: SessionLogState;
}>;

const corruptPathError = (
	sourceSessionId: SessionId,
	message: string,
	sequence?: number
): SessionLogError =>
	new SessionLogError(
		"session_log_corrupt",
		sourceSessionId,
		message,
		omitUndefined({ sequence })
	);

// --- Path selection ---------------------------------------------------------

type HistoryPath = Readonly<{
	compactions: readonly SessionCompactionPayload[];
	/** Ordered by sequence, which is also parent-to-child order on one path. */
	entries: readonly SessionLogEntry[];
	records: readonly SessionRecord[];
}>;

/** The history entry a log event commits, including the creation Record's. */
export const historyEntryIdFromSessionLogEntry = ({
	envelope,
}: SessionLogEntry): SessionHistoryEntryId | undefined => {
	const value =
		envelope.type === "session.created"
			? envelope.payload.initialHistoryEntryId
			: isSessionHistoryEntryEventType(envelope.type) &&
				envelope.payload.historyEntryId;
	return typeof value === "string" ? toSessionHistoryEntryId(value) : undefined;
};

const selectHistoryPath = (
	source: SessionLogState,
	sourceSessionId: SessionId,
	pathEndEntryId: SessionHistoryEntryId | null
): HistoryPath => {
	const entryIds =
		pathEndEntryId === null
			? new Set<SessionHistoryEntryId>()
			: sessionHistoryPathToEntryFromLog(
					source,
					sourceSessionId,
					pathEndEntryId
				);
	const entries = source.entries.filter((entry) => {
		const entryId = historyEntryIdFromSessionLogEntry(entry);
		return entryId !== undefined && entryIds.has(entryId);
	});
	return {
		compactions: entries.flatMap(({ envelope }) =>
			envelope.type === "compaction.committed"
				? [parseSessionCompactionPayload(envelope.payload)]
				: []
		),
		entries,
		records: entries.flatMap((entry) => {
			const record = recordFromSessionLogEntry(entry);
			return record === undefined ? [] : [record];
		}),
	};
};

/** The Records from the root to one history entry, in conversation order. */
export const sessionRecordsOnHistoryPath = (
	source: SessionLogState,
	sourceSessionId: SessionId,
	pathEndEntryId: SessionHistoryEntryId
): readonly SessionRecord[] =>
	selectHistoryPath(source, sourceSessionId, pathEndEntryId).records;

// --- Identities -------------------------------------------------------------

type IdentityMap<Id> = Readonly<{
	/** Returns undefined when the path does not contain the source identity. */
	find: (sourceId: string) => Id | undefined;
	/** Throws when the path does not contain the source identity. */
	require: (sourceId: string) => Id;
}>;

type PathIdentities = Readonly<{
	compactions: IdentityMap<CompactionId>;
	messages: IdentityMap<SessionMessageId>;
	records: IdentityMap<SessionRecordId>;
	submissions: IdentityMap<SubmissionId>;
	toolBatches: IdentityMap<ModelStepId>;
	toolCalls: IdentityMap<string>;
	turns: IdentityMap<AgentTurnId>;
}>;

/**
 * Maps every identity on the path to one derived from the target Session, so a
 * retry for the same target produces the same identities.
 */
const createPathIdentities = (
	path: HistoryPath,
	sourceSessionId: SessionId,
	targetSessionId: SessionId
): PathIdentities => {
	const identityMap = <Id>(
		kind: string,
		sourceIds: Iterable<string>,
		toId: (value: string) => Id
	): IdentityMap<Id> => {
		const ids = new Map<string, Id>();
		for (const sourceId of sourceIds) {
			const digest = new Bun.CryptoHasher("sha256")
				.update(`${targetSessionId}\0${kind}\0${sourceId}`)
				.digest("hex")
				.slice(0, 32);
			ids.set(sourceId, toId(`fork-${kind}-${digest}`));
		}
		return {
			find: (sourceId) => ids.get(sourceId),
			require: (sourceId) => {
				const id = ids.get(sourceId);
				if (id === undefined) {
					throw corruptPathError(
						sourceSessionId,
						`Session history path references a ${kind} outside the path.`
					);
				}
				return id;
			},
		};
	};
	const messages = path.records.flatMap((record) => record.messages);
	const toolCallParts = messages.flatMap(({ parts }) =>
		parts.flatMap((part) => (part.type === "tool-call" ? [part] : []))
	);
	return {
		compactions: identityMap(
			"compaction",
			path.compactions.map(({ id }) => id),
			toCompactionId
		),
		messages: identityMap(
			"message",
			messages.map(({ id }) => id),
			toSessionMessageId
		),
		records: identityMap(
			"record",
			path.records.map(({ id }) => id),
			toSessionRecordId
		),
		submissions: identityMap(
			"submission",
			messages.flatMap(({ metadata }) =>
				metadata?.submissionId === undefined ? [] : [metadata.submissionId]
			),
			toSubmissionId
		),
		toolBatches: identityMap(
			"tool-batch",
			toolCallParts.flatMap(({ toolBatch }) =>
				toolBatch === undefined ? [] : [toolBatch.id]
			),
			toModelStepId
		),
		toolCalls: identityMap(
			"tool",
			toolCallParts.flatMap(({ toolBatch, toolCallId }) => [
				toolCallId,
				...(toolBatch?.toolCallIds ?? []),
			]),
			String
		),
		turns: identityMap(
			"turn",
			path.records.map(({ turnId }) => turnId),
			toAgentTurnId
		),
	};
};

const mapOptional = <Id>(
	map: IdentityMap<Id>,
	sourceId: string | undefined
): Id | undefined =>
	sourceId === undefined ? undefined : map.require(sourceId);

// --- Remapping --------------------------------------------------------------

type SessionRecordMessage = SessionRecord["messages"][number];
type SessionRecordMessagePart = SessionRecordMessage["parts"][number];

const remapMessageMetadata = (
	message: SessionRecordMessage,
	identities: PathIdentities
): SessionRecordMessage["metadata"] => {
	if (message.metadata === undefined) {
		return;
	}
	// Submission state belongs to the source; the copy owes no delivery.
	const {
		submissionFailure: _failure,
		submissionStatus: _status,
		...metadata
	} = message.metadata;
	const submissionId = mapOptional(
		identities.submissions,
		metadata.submissionId
	);
	return {
		...metadata,
		...omitUndefined({
			joinedTurnId: mapOptional(identities.turns, metadata.joinedTurnId),
			sourceUserMessageId: mapOptional(
				identities.messages,
				metadata.sourceUserMessageId
			),
			submissionId,
			submissionStatus:
				message.role === "user" && submissionId !== undefined
					? ("processed" as const)
					: undefined,
		}),
	};
};

const remapMessagePart = (
	part: SessionRecordMessagePart,
	{ toolBatches, toolCalls }: PathIdentities
): SessionRecordMessagePart => {
	if (part.type !== "tool-call") {
		return part;
	}
	type ToolCallId = typeof part.toolCallId;
	return {
		...part,
		toolCallId: toolCalls.require(part.toolCallId) as ToolCallId,
		...omitUndefined({
			toolBatch:
				part.toolBatch === undefined
					? undefined
					: {
							id: toolBatches.require(part.toolBatch.id),
							toolCallIds: part.toolBatch.toolCallIds.map(
								(toolCallId) => toolCalls.require(toolCallId) as ToolCallId
							),
						},
		}),
	};
};

const remapRecord = (
	record: SessionRecord,
	identities: PathIdentities
): SessionRecord => ({
	...record,
	id: identities.records.require(record.id),
	messages: record.messages.map((message) => ({
		...message,
		id: identities.messages.require(message.id),
		...omitUndefined({ metadata: remapMessageMetadata(message, identities) }),
		parts: message.parts.map((part) => remapMessagePart(part, identities)),
	})),
	turnId: identities.turns.require(record.turnId),
});

const remapCompaction = (
	compaction: SessionCompactionPayload,
	{ compactions, messages, turns }: PathIdentities,
	sequence: number
): SessionCompactionPayload => {
	const { overflowSourceTurnId, ...summary } = compaction.summary;
	return {
		...compaction,
		firstKeptUiMessageId: messages.require(compaction.firstKeptUiMessageId),
		id: compactions.require(compaction.id),
		priorCompactionId:
			compaction.priorCompactionId === null
				? null
				: compactions.require(compaction.priorCompactionId),
		sequence,
		summary: {
			...summary,
			...omitUndefined({
				// The overflowed turn may never have committed a Record.
				overflowSourceTurnId:
					overflowSourceTurnId === undefined
						? undefined
						: turns.find(overflowSourceTurnId),
			}),
			coveredMessageIds: summary.coveredMessageIds.map((messageId) =>
				messages.require(messageId)
			),
		},
		throughMessageUiId: messages.require(compaction.throughMessageUiId),
	};
};

// --- Provenance -------------------------------------------------------------

const requireModelIdentity = (
	value: unknown,
	sourceSessionId: SessionId
): ProviderModelSelection => {
	const model = normalizeProviderModelSelection(value);
	if (model === null) {
		throw corruptPathError(
			sourceSessionId,
			"Session history path contains an invalid Model identity."
		);
	}
	return model;
};

const recordUsage = (
	record: SessionRecord,
	sourceSessionId: SessionId
): SessionUsageContribution[] => {
	if (
		record.outcome.kind !== "assistant" ||
		record.outcome.terminal.kind !== "completed" ||
		record.outcome.terminal.usage === undefined
	) {
		return [];
	}
	return [
		{
			cost: null,
			identity: {
				kind: "record",
				recordId: record.id,
				sessionId: sourceSessionId,
			},
			// Record execution settings (such as ThinkingLevel) are not Model identity.
			model: requireModelIdentity(
				providerModelSelectionForProviderModel(
					record.model,
					record.model.pluginProviderSource
				),
				sourceSessionId
			),
			turnId: record.turnId,
			usage: record.outcome.terminal.usage,
		},
	];
};

const collectInheritedUsage = (
	{ source, sourceSessionId, throughSequence }: SessionLogDerivationInput,
	path: HistoryPath,
	identities: PathIdentities
): SessionUsageContribution[] => {
	const sourceForkEntry = source.entries.find(
		({ envelope }) => envelope.type === "session.forked"
	);
	const sourceFork =
		sourceForkEntry === undefined
			? undefined
			: toSessionForkProvenance(sourceForkEntry.envelope.payload);
	const alreadyInherited = new Set<string>([
		...(sourceFork?.inheritedRecordIds ?? []),
		...(sourceFork?.inheritedCompactionIds ?? []),
	]);
	const summaryUsage = source.entries.flatMap(({ envelope }) => {
		const { payload, sequence, type } = envelope;
		const compactionId =
			type === "usage.committed" &&
			sequence <= throughSequence &&
			payload.kind === "compaction-summary" &&
			typeof payload.compactionId === "string" &&
			identities.compactions.find(payload.compactionId) !== undefined
				? toCompactionId(payload.compactionId)
				: undefined;
		return compactionId === undefined ? [] : [{ compactionId, payload }];
	});
	const compactionsWithUsageEntry = new Set<string>(
		summaryUsage.map(({ compactionId }) => compactionId)
	);
	const contributions: SessionUsageContribution[] = [
		...(sourceFork?.inheritedUsage ?? []),
		...path.records
			.filter(({ id }) => !alreadyInherited.has(id))
			.flatMap((record) => recordUsage(record, sourceSessionId)),
		...summaryUsage.map(({ compactionId, payload }) => ({
			compactionId,
			cost:
				payload.costUsd === null || payload.costUsd === undefined
					? null
					: ({ amount: Number(payload.costUsd), unit: "USD" } as const),
			identity: {
				entryId: toSessionUsageEntryId(String(payload.id)),
				kind: "usage-entry" as const,
				sessionId: sourceSessionId,
			},
			model: requireModelIdentity(payload.model, sourceSessionId),
			usage: payload.usage as SessionUsageContribution["usage"],
		})),
		...path.compactions.flatMap((compaction) =>
			compaction.summarizationUsage === null ||
			compactionsWithUsageEntry.has(compaction.id) ||
			alreadyInherited.has(compaction.id)
				? []
				: [
						{
							compactionId: toCompactionId(compaction.id),
							cost: null,
							identity: {
								compactionId: toCompactionId(compaction.id),
								kind: "compaction" as const,
								sessionId: sourceSessionId,
							},
							model: requireModelIdentity(
								compaction.summarizationModel,
								sourceSessionId
							),
							usage: compaction.summarizationUsage,
						},
					]
		),
	];
	// Usage the source itself inherited can belong to a path this one leaves out.
	return contributions.flatMap((contribution) => {
		const turnId =
			contribution.turnId && identities.turns.find(contribution.turnId);
		const compactionId =
			contribution.compactionId &&
			identities.compactions.find(contribution.compactionId);
		return turnId === undefined && compactionId === undefined
			? []
			: [{ ...contribution, ...omitUndefined({ compactionId, turnId }) }];
	});
};

type SourceSubmission = Readonly<{
	failure?: string;
	messageId: SessionMessageId;
	recordId: SessionRecordId;
	status?: SessionSubmissionStatus;
}>;

const collectInheritedSubmissions = (
	path: HistoryPath,
	identities: PathIdentities,
	sourceSessionId: SessionId
): SessionForkSubmissionProvenance[] => {
	const submissions = new Map<SubmissionId, SourceSubmission>();
	for (const record of path.records) {
		for (const { id, metadata, role } of record.messages) {
			if (role !== "user" || metadata?.submissionId === undefined) {
				continue;
			}
			if (submissions.has(metadata.submissionId)) {
				throw corruptPathError(
					sourceSessionId,
					"Session history path contains a duplicate Submission identity."
				);
			}
			submissions.set(metadata.submissionId, {
				messageId: id,
				recordId: record.id,
				...omitUndefined({
					failure: metadata.submissionFailure,
					status: metadata.submissionStatus,
				}),
			});
		}
	}
	for (const { envelope } of path.entries) {
		if (envelope.type !== "submission.status-updated") {
			continue;
		}
		const update = parseSessionSubmissionStatusPayload(envelope.payload);
		const submissionId = toSubmissionId(update.submissionId);
		const submission = submissions.get(submissionId);
		if (
			submission === undefined ||
			submission.messageId !== update.messageId ||
			submission.recordId !== update.recordId
		) {
			throw corruptPathError(
				sourceSessionId,
				"Session history path contains a Submission status without its source message.",
				envelope.sequence
			);
		}
		submissions.set(submissionId, {
			...submission,
			...omitUndefined({
				failure: update.status === "failed" ? update.failure : undefined,
			}),
			status: update.status,
		});
	}
	return [...submissions].flatMap(([submissionId, submission]) =>
		submission.status === undefined
			? []
			: [
					{
						...omitUndefined({
							failure:
								submission.status === "failed" ? submission.failure : undefined,
						}),
						sourceMessageId: submission.messageId,
						sourceRecordId: submission.recordId,
						sourceSubmissionId: submissionId,
						status: submission.status,
						targetMessageId: identities.messages.require(submission.messageId),
						targetRecordId: identities.records.require(submission.recordId),
						targetSubmissionId: identities.submissions.require(submissionId),
					},
				]
	);
};

/** Describes the inherited history at the last valid checkpoint on the path. */
const createProvenance = (
	input: SessionLogDerivationInput,
	path: HistoryPath,
	identities: PathIdentities
): SessionForkedPayload | undefined => {
	const { source, sourceSessionId } = input;
	const inheritedUsage = collectInheritedUsage(input, path, identities);
	for (const entry of path.entries.toReversed()) {
		const recordId = recordFromSessionLogEntry(entry)?.id;
		if (recordId === undefined) {
			continue;
		}
		const checkpoint = assessSessionForkCheckpoint(path.records, recordId);
		if (checkpoint.kind === "invalid") {
			continue;
		}
		return {
			inheritedCompactionIds: path.compactions.map(({ id }) =>
				identities.compactions.require(id)
			),
			inheritedRecordIds: path.records.map(({ id }) =>
				identities.records.require(id)
			),
			inheritedSubmissions: collectInheritedSubmissions(
				path,
				identities,
				sourceSessionId
			),
			inheritedUsage,
			sourceLogId: source.logId,
			sourceMessageId: checkpoint.messageId,
			sourceRecordId: recordId,
			sourceSequence: entry.envelope.sequence,
			sourceSessionId,
			sourceTurnId: checkpoint.record.turnId,
			targetMessageId: identities.messages.require(checkpoint.messageId),
			targetRecordId: identities.records.require(recordId),
			targetTurnId: identities.turns.require(checkpoint.record.turnId),
		};
	}
	if (inheritedUsage.length > 0) {
		throw corruptPathError(
			sourceSessionId,
			"Session history path has usage but no valid checkpoint to inherit it from."
		);
	}
};

// --- Log assembly -----------------------------------------------------------

type DerivedEvent = Readonly<{
	operationId: string;
	payload: Readonly<Record<string, unknown>>;
	timestamp: string;
	type: SessionLogEventType;
}>;

const createCreationEvent = (
	{
		bundleProvenance,
		createdAt,
		source,
		sourceSessionId,
		targetSessionId,
	}: SessionLogDerivationInput,
	path: HistoryPath,
	identities: PathIdentities
): DerivedEvent => {
	const creation = source.entries.find(
		({ envelope }) => envelope.type === "session.created"
	);
	if (creation === undefined) {
		throw corruptPathError(
			sourceSessionId,
			"Session log is missing its creation checkpoint."
		);
	}
	const {
		activeLeafId: _activeLeafId,
		bundleProvenance: _bundleProvenance,
		initialHistoryEntryId: _initialHistoryEntryId,
		initialRecord: _initialRecord,
		lastMessageAt: _lastMessageAt,
		...settings
	} = creation.envelope.payload;
	// The creation Record is inherited only when the path runs through it.
	const sourceRecord = path.entries.includes(creation)
		? recordFromSessionLogEntry(creation)
		: undefined;
	const initialRecord =
		sourceRecord === undefined
			? undefined
			: remapRecord(sourceRecord, identities);
	const initialHistoryEntryId =
		initialRecord === undefined
			? undefined
			: sessionHistoryEntryIdForRecord(targetSessionId, initialRecord.id);
	return {
		operationId: `create-${targetSessionId}`,
		payload: {
			...settings,
			activeLeafId: initialHistoryEntryId ?? null,
			createdAt,
			lastMessageAt: initialRecord === undefined ? null : createdAt,
			...omitUndefined({
				bundleProvenance,
				initialHistoryEntryId,
				initialRecord,
			}),
		},
		timestamp: createdAt,
		type: "session.created",
	};
};

type DerivedHistoryEvent = Readonly<{
	operationId: string;
	payload: Readonly<Record<string, unknown>>;
}>;

const remapHistoryEvent = (
	type: SessionHistoryEntryEventType,
	{ envelope }: SessionLogEntry,
	identities: PathIdentities,
	compactions: ReadonlyMap<string, SessionCompactionPayload>,
	sourceSessionId: SessionId
): DerivedHistoryEvent => {
	const { payload, sequence } = envelope;
	const operationId = `inherited-${type.replaceAll(".", "-")}-${sequence}`;
	switch (type) {
		case "record.committed": {
			const record = remapRecord(payload.record as SessionRecord, identities);
			return {
				operationId: `record-${record.id}`,
				payload: { ...payload, record },
			};
		}
		case "compaction.committed": {
			const compaction = compactions.get(
				parseSessionCompactionPayload(payload).id
			);
			if (compaction === undefined) {
				throw corruptPathError(
					sourceSessionId,
					"Session history path Compaction could not be remapped.",
					sequence
				);
			}
			return {
				operationId: `compaction-${compaction.id}`,
				payload: compaction,
			};
		}
		case "context.edited": {
			const edit = parseSessionContextEditPayload(payload);
			// The prefix is what marks an edit as hiding a failed attempt.
			const editOperationId = isFailedAttemptContextEdit(edit.operationId)
				? `${FAILED_ATTEMPT_CONTEXT_EDIT_OPERATION_PREFIX}${operationId}`
				: operationId;
			return {
				operationId: editOperationId,
				payload: {
					...edit,
					operationId: editOperationId,
					targetId: identities.messages.require(edit.targetId),
				},
			};
		}
		case "submission.status-updated": {
			const update = parseSessionSubmissionStatusPayload(payload);
			return {
				operationId,
				payload: {
					messageId: identities.messages.require(update.messageId),
					recordId: identities.records.require(update.recordId),
					status: "processed",
					submissionId: identities.submissions.require(update.submissionId),
				},
			};
		}
		case "plugin.entry-appended":
		case "plugin.state-deleted":
		case "plugin.state-replaced":
			return { operationId, payload };
		default:
			return type satisfies never;
	}
};

const createInheritedEvents = (
	{
		source,
		sourceSessionId,
		targetSessionId,
		throughSequence,
	}: SessionLogDerivationInput,
	path: HistoryPath,
	identities: PathIdentities,
	initialHistoryEntryId: unknown
): DerivedEvent[] => {
	const pathEntries = new Set(path.entries);
	const compactions = new Map<string, SessionCompactionPayload>();
	for (const compaction of path.compactions) {
		compactions.set(
			compaction.id,
			remapCompaction(compaction, identities, compactions.size + 1)
		);
	}
	const events: DerivedEvent[] = [];
	let parentEntryId = initialHistoryEntryId ?? null;
	for (const entry of source.entries) {
		const { payload, sequence, timestamp, type } = entry.envelope;
		if (type === "session.metadata-updated" && sequence <= throughSequence) {
			events.push({
				operationId: `inherited-metadata-${sequence}`,
				payload,
				timestamp,
				type,
			});
		}
		if (!(isSessionHistoryEntryEventType(type) && pathEntries.has(entry))) {
			continue;
		}
		const event = remapHistoryEvent(
			type,
			entry,
			identities,
			compactions,
			sourceSessionId
		);
		const historyEntryId =
			type === "record.committed"
				? sessionHistoryEntryIdForRecord(
						targetSessionId,
						(event.payload.record as SessionRecord).id
					)
				: sessionHistoryEntryIdForOperation(targetSessionId, event.operationId);
		events.push({
			operationId: event.operationId,
			payload: {
				...event.payload,
				activeLeafId: historyEntryId,
				historyEntryId,
				parentEntryId,
			},
			timestamp,
			type,
		});
		parentEntryId = historyEntryId;
	}
	return events;
};

const encodeDerivedLog = (
	targetSessionId: SessionId,
	createdAt: string,
	events: readonly DerivedEvent[]
): Uint8Array => {
	const header = createSessionLogHeader(
		targetSessionId,
		randomUUIDv7(),
		createdAt
	);
	const lines = [encodeSessionLogLine(header)];
	let previousHash = header.entryHash;
	for (const event of events) {
		const envelope = createSessionLogEvent({
			...event,
			previousHash,
			sequence: lines.length,
			sessionId: targetSessionId,
		});
		lines.push(encodeSessionLogLine(envelope));
		previousHash = envelope.entryHash;
	}
	return Bun.concatArrayBuffers(lines, Number.POSITIVE_INFINITY, true);
};

/**
 * Builds a new, independent Session Log from one path through a source
 * Session's history. It reads and writes no files: callers hold the source
 * writer while reading `source`, and own publishing the returned bytes.
 *
 * A reference that leaves the path means the source log is damaged, and throws
 * `session_log_corrupt` rather than dropping the entry that holds it.
 */
export const deriveSessionLog = (
	input: SessionLogDerivationInput
): DerivedSessionLog => {
	const { createdAt, source, sourceSessionId, targetSessionId } = input;
	const path = selectHistoryPath(source, sourceSessionId, input.pathEndEntryId);
	const identities = createPathIdentities(
		path,
		sourceSessionId,
		targetSessionId
	);
	const creation = createCreationEvent(input, path, identities);
	const provenance = createProvenance(input, path, identities);
	const logBytes = encodeDerivedLog(targetSessionId, createdAt, [
		creation,
		...(provenance === undefined
			? []
			: [
					{
						operationId: input.provenanceOperationId,
						payload: provenance,
						timestamp: createdAt,
						type: "session.forked" as const,
					},
				]),
		...createInheritedEvents(
			input,
			path,
			identities,
			creation.payload.initialHistoryEntryId
		),
	]);
	return { logBytes, state: decodeSessionLog(targetSessionId, logBytes) };
};
