import { describe, expect, test } from "bun:test";
import {
	SESSION_RECORD_VERSION,
	type SessionRecord,
	toSubmissionId,
} from "@wincode/agent-core";
import { DEFAULT_PROVIDER_MODEL_SELECTION } from "@/modules/providers/provider-model-selection";
import { isFailedAttemptContextEdit } from "@/modules/sessions/context-edits";
import { createSessionUserMessage } from "@/modules/sessions/message";
import {
	createSessionLogEvent,
	createSessionLogHeader,
	parseSessionForkedPayload,
	recordFromSessionLogEntry,
	type SessionLogEnvelope,
	SessionLogError,
	type SessionLogEventType,
	type SessionLogState,
	sessionHistoryEntryIdForOperation,
	sessionHistoryEntryIdForRecord,
} from "@/modules/sessions/storage/session-jsonl-codec";
import {
	deriveSessionLog,
	type SessionLogDerivationInput,
} from "@/modules/sessions/storage/session-log-derivation";
import { buildUserSessionRecord } from "@/modules/sessions/storage/session-record";
import { type SessionHistoryEntryId, toSessionId } from "@/shared/identifiers";
import {
	agentId,
	agentTurnId,
	compactionId,
	sessionMessageId,
	sessionRecordId,
} from "../support/identifiers";

const SOURCE_ID = toSessionId("derivation-source");
const TARGET_ID = toSessionId("derivation-target");
const SOURCE_TIME = "2026-01-01T00:00:00.000Z";
const TARGET_TIME = "2026-02-02T00:00:00.000Z";
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

const userRecord = (name: string): SessionRecord =>
	buildUserSessionRecord({
		agentId: agentId("build"),
		message: createSessionUserMessage(
			name,
			undefined,
			[],
			[],
			sessionMessageId(`${name}-message`)
		),
		model: DEFAULT_PROVIDER_MODEL_SELECTION,
		turnId: agentTurnId(`${name}-turn`),
	});

const answerRecord = (name: string, question: string): SessionRecord => ({
	agentId: agentId("build"),
	id: sessionRecordId(`${name}-record`),
	messages: [
		{
			id: sessionMessageId(`${name}-message`),
			parts: [{ text: name, type: "text" }],
			role: "assistant",
		},
	],
	model: DEFAULT_PROVIDER_MODEL_SELECTION,
	outcome: {
		kind: "assistant",
		terminal: {
			finishedAt: 1_800_000_000_000,
			kind: "completed",
			usage: USAGE,
		},
	},
	turnId: agentTurnId(`${question}-turn`),
	version: SESSION_RECORD_VERSION,
});

/** Builds source logs in memory so a test names only the events it needs. */
const createSource = (
	initialRecord?: SessionRecord,
	creationFields: Readonly<Record<string, unknown>> = {}
) => {
	const header = createSessionLogHeader(SOURCE_ID, "source-log", SOURCE_TIME);
	const envelopes: SessionLogEnvelope[] = [header];
	let leaf: SessionHistoryEntryId | null =
		initialRecord === undefined
			? null
			: sessionHistoryEntryIdForRecord(SOURCE_ID, initialRecord.id);
	const append = (
		type: SessionLogEventType,
		operationId: string,
		payload: Readonly<Record<string, unknown>>
	): void => {
		envelopes.push(
			createSessionLogEvent({
				operationId,
				payload,
				previousHash: envelopes.at(-1)?.entryHash ?? null,
				sequence: envelopes.length,
				sessionId: SOURCE_ID,
				timestamp: SOURCE_TIME,
				type,
			})
		);
	};
	append("session.created", `create-${SOURCE_ID}`, {
		activeLeafId: leaf,
		createdAt: SOURCE_TIME,
		editMode: "hashline",
		lastMessageAt: initialRecord === undefined ? null : SOURCE_TIME,
		pinned: false,
		title: "Source",
		...(initialRecord === undefined
			? {}
			: { initialHistoryEntryId: leaf, initialRecord }),
		...creationFields,
	});
	const appendHistory = (
		type: SessionLogEventType,
		operationId: string,
		payload: Readonly<Record<string, unknown>>,
		historyEntryId = sessionHistoryEntryIdForOperation(SOURCE_ID, operationId)
	): SessionHistoryEntryId => {
		append(type, operationId, {
			...payload,
			activeLeafId: historyEntryId,
			historyEntryId,
			parentEntryId: leaf,
		});
		leaf = historyEntryId;
		return historyEntryId;
	};
	return {
		append,
		appendHistory,
		leaf: () => leaf,
		navigate: (target: SessionHistoryEntryId | null): void => {
			append("session.history-navigated", `navigate-${envelopes.length}`, {
				activeLeafId: target,
				previousActiveLeafId: leaf,
			});
			leaf = target;
		},
		record: (record: SessionRecord): SessionHistoryEntryId =>
			appendHistory(
				"record.committed",
				`record-${record.id}`,
				{ record },
				sessionHistoryEntryIdForRecord(SOURCE_ID, record.id)
			),
		state: (): SessionLogState => ({
			entries: envelopes.map((envelope) => ({
				endOffset: 0,
				envelope,
				startOffset: 0,
			})),
			lastHash: envelopes.at(-1)?.entryHash ?? "",
			logId: "source-log",
			nextOffset: 0,
			nextSequence: envelopes.length,
		}),
	};
};

type Source = ReturnType<typeof createSource>;

const derive = (
	source: Source,
	overrides: Partial<SessionLogDerivationInput> = {}
) => {
	const state = source.state();
	return deriveSessionLog({
		createdAt: TARGET_TIME,
		pathEndEntryId: source.leaf(),
		provenanceOperationId: "derivation-provenance",
		source: state,
		sourceSessionId: SOURCE_ID,
		targetSessionId: TARGET_ID,
		throughSequence: state.nextSequence - 1,
		...overrides,
	}).state;
};

const texts = (state: SessionLogState): string[] =>
	state.entries.flatMap((entry) =>
		(recordFromSessionLogEntry(entry)?.messages ?? []).flatMap(({ parts }) =>
			parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
		)
	);

const payloadOf = (state: SessionLogState, type: SessionLogEventType) => {
	const entry = state.entries.find(({ envelope }) => envelope.type === type);
	if (entry === undefined) {
		throw new Error(`The derived log has no ${type} event.`);
	}
	return entry.envelope.payload;
};

const compactionPayload = (
	name: string,
	covered: string,
	kept: string,
	priorCompactionId: string | null = null
) => ({
	completedAt: SOURCE_TIME,
	createdAt: SOURCE_TIME,
	estimatedTokensAfter: 10,
	firstKeptAssistantPartIndex: null,
	firstKeptUiMessageId: `${kept}-message`,
	focus: null,
	id: compactionId(name),
	priorCompactionId,
	sequence: 7,
	summarizationModel: DEFAULT_PROVIDER_MODEL_SELECTION,
	summarizationThinkingLevel: null,
	summarizationUsage: USAGE,
	summary: {
		coveredMessageIds: [`${covered}-message`],
		formatVersion: 1,
		text: "Summary.",
	},
	throughMessageUiId: `${covered}-message`,
	tokensBefore: 100,
	trigger: "manual",
});

describe("path selection", () => {
	test("a path that starts from the root leaves out the creation Record and its last-message time", () => {
		const source = createSource(userRecord("abandoned"));
		source.navigate(null);
		source.record(userRecord("fresh"));
		source.record(answerRecord("answer", "fresh"));

		const derived = derive(source);

		expect(texts(derived)).toEqual(["fresh", "answer"]);
		expect(payloadOf(derived, "session.created")).toMatchObject({
			activeLeafId: null,
			lastMessageAt: null,
		});
	});

	test("a path ending on an inactive sibling leaves out the active branch", () => {
		const source = createSource(userRecord("shared"));
		const fork = source.leaf();
		const inactive = source.record(answerRecord("inactive", "shared"));
		source.navigate(fork);
		source.record(answerRecord("active", "shared"));

		expect(texts(derive(source, { pathEndEntryId: inactive }))).toEqual([
			"shared",
			"inactive",
		]);
	});

	test("an empty path derives a Session with settings but no history or provenance", () => {
		const source = createSource(userRecord("abandoned"));
		source.navigate(null);

		const derived = derive(source);

		expect(derived.entries.map(({ envelope }) => envelope.type)).toEqual([
			"session.header",
			"session.created",
		]);
		expect(payloadOf(derived, "session.created").title).toBe("Source");
	});

	test("metadata committed after the cutoff is not inherited", () => {
		const source = createSource(userRecord("question"));
		source.record(answerRecord("answer", "question"));
		source.append("session.metadata-updated", "title-before", {
			title: "Before",
		});
		const throughSequence = source.state().nextSequence - 1;
		source.append("session.metadata-updated", "title-after", {
			title: "After",
		});

		const titles = derive(source, { throughSequence }).entries.flatMap(
			({ envelope }) =>
				envelope.type === "session.metadata-updated"
					? [envelope.payload.title]
					: []
		);

		expect(titles).toEqual(["Before"]);
	});
});

describe("remapping", () => {
	test("every history entry kind is copied in order under new identities", () => {
		const submitted = userRecord("question");
		const [message] = submitted.messages;
		if (message === undefined) {
			throw new Error("The user Record fixture has no message.");
		}
		const source = createSource({
			...submitted,
			messages: [
				{
					...message,
					metadata: {
						...message.metadata,
						submissionId: toSubmissionId("source-submission"),
						submissionStatus: "pending",
					},
				},
			],
		});
		source.appendHistory("submission.status-updated", "status", {
			failure: "Provider failed.",
			messageId: "question-message",
			recordId: submitted.id,
			status: "failed",
			submissionId: "source-submission",
		});
		source.record(answerRecord("answer", "question"));
		source.appendHistory("plugin.entry-appended", "plugin-entry", {
			entryType: "note",
			payload: { text: "kept" },
			pluginId: "notes",
		});
		source.appendHistory("plugin.state-replaced", "plugin-set", {
			key: "draft",
			pluginId: "notes",
			schemaVersion: 1,
			value: { text: "kept" },
		});
		source.appendHistory("plugin.state-deleted", "plugin-delete", {
			key: "draft",
			pluginId: "notes",
			schemaVersion: 1,
		});
		source.appendHistory("context.edited", "omit-failed-edit", {
			operationId: "omit-failed-edit",
			replacement: null,
			targetId: "answer-message",
		});
		source.appendHistory(
			"compaction.committed",
			"compaction",
			compactionPayload("source-compaction", "question", "answer")
		);

		const derived = derive(source);

		const history = derived.entries.slice(3).map(({ envelope }) => envelope);
		expect(history.map(({ type }) => type)).toEqual([
			"submission.status-updated",
			"record.committed",
			"plugin.entry-appended",
			"plugin.state-replaced",
			"plugin.state-deleted",
			"context.edited",
			"compaction.committed",
		]);
		const initialEntryId = payloadOf(
			derived,
			"session.created"
		).initialHistoryEntryId;
		expect(history.map(({ payload }) => payload.parentEntryId)).toEqual([
			initialEntryId,
			...history.slice(0, -1).map(({ payload }) => payload.historyEntryId),
		]);
		// Source identities may appear only in the provenance checkpoint.
		const copied = JSON.stringify(
			derived.entries
				.filter(({ envelope }) => envelope.type !== "session.forked")
				.map(({ envelope }) => envelope)
		);
		for (const sourceIdentity of [
			SOURCE_ID,
			submitted.id,
			"question-message",
			"question-turn",
			"answer-message",
			"answer-record",
			"source-submission",
			"source-compaction",
		]) {
			expect(copied).not.toContain(sourceIdentity);
		}
		// A failed Submission must not be delivered again by the copy.
		expect(payloadOf(derived, "submission.status-updated").status).toBe(
			"processed"
		);
		expect(
			isFailedAttemptContextEdit(
				String(payloadOf(derived, "context.edited").operationId)
			)
		).toBe(true);
		expect(payloadOf(derived, "compaction.committed").sequence).toBe(1);
		const provenance = parseSessionForkedPayload(
			payloadOf(derived, "session.forked")
		);
		expect(provenance).toMatchObject({
			inheritedSubmissions: [{ failure: "Provider failed.", status: "failed" }],
			sourceMessageId: "answer-message",
			sourceSessionId: SOURCE_ID,
		});
		expect(
			provenance.inheritedUsage.map(({ identity }) => identity.kind)
		).toEqual(["record", "compaction"]);
	});

	test("a retry for the same target derives the same events", () => {
		const source = createSource(userRecord("question"));
		source.record(answerRecord("answer", "question"));
		const events = () =>
			derive(source)
				.entries.slice(1)
				.map(({ envelope: { operationId, payload, type } }) => ({
					operationId,
					payload,
					type,
				}));

		expect(events()).toEqual(events());
	});

	test("bundle provenance describes the derived log, not the Session it was derived from", () => {
		const source = createSource(userRecord("question"), {
			bundleProvenance: { activeLeafId: null, sourceSessionId: "older-source" },
		});
		source.record(answerRecord("answer", "question"));
		const bundleProvenance = {
			activeLeafId: source.leaf(),
			sourceSessionId: SOURCE_ID,
		};

		expect(payloadOf(derive(source), "session.created")).not.toHaveProperty(
			"bundleProvenance"
		);
		expect(
			payloadOf(derive(source, { bundleProvenance }), "session.created")
				.bundleProvenance
		).toEqual(bundleProvenance);
	});
});

describe("references outside the path", () => {
	const sourceWithSibling = (): Source => {
		const source = createSource(userRecord("sibling"));
		source.navigate(null);
		source.record(userRecord("question"));
		source.record(answerRecord("answer", "question"));
		return source;
	};
	const expectCorrupt = (source: Source): void => {
		let thrown: unknown;
		try {
			derive(source);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SessionLogError);
		// The damaged log is the source; the target was never published.
		expect(thrown).toMatchObject({
			code: "session_log_corrupt",
			sessionId: SOURCE_ID,
		});
	};

	test("a compaction covering a sibling message is refused instead of dropped", () => {
		const source = sourceWithSibling();
		source.appendHistory(
			"compaction.committed",
			"compaction",
			compactionPayload("crossing", "sibling", "answer")
		);
		expectCorrupt(source);
	});

	test("a compaction extending one that is not on the path is refused", () => {
		const source = sourceWithSibling();
		source.appendHistory(
			"compaction.committed",
			"compaction",
			compactionPayload("orphan", "question", "answer", "missing-compaction")
		);
		expectCorrupt(source);
	});

	test("a context edit targeting a sibling message is refused instead of dropped", () => {
		const source = sourceWithSibling();
		source.appendHistory("context.edited", "edit", {
			operationId: "edit",
			replacement: { text: "Edited." },
			targetId: "sibling-message",
		});
		expectCorrupt(source);
	});

	test("a Submission status for a sibling message is refused instead of dropped", () => {
		const source = sourceWithSibling();
		source.appendHistory("submission.status-updated", "status", {
			messageId: "sibling-message",
			recordId: "sibling-record",
			status: "processed",
			submissionId: "sibling-submission",
		});
		expectCorrupt(source);
	});
});
