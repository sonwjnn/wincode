import type { SessionAttachmentStore } from "../../modules/sessions/storage/attachment-store";
import type { SessionDatabase } from "../../modules/sessions/storage/client";
import {
	createDrizzleSessionStore,
	type SessionJsonlProjectionStore,
} from "../../modules/sessions/storage/drizzle-session-store";
import { resolveLocalSessionLogRoot } from "../../modules/sessions/storage/path";
import {
	createSessionJsonlStore,
	type SessionJsonlStoreTestObserver,
} from "../../modules/sessions/storage/session-jsonl-store";
import type { SessionLogFileIo } from "../../modules/sessions/storage/session-log";
import type { SessionStorage } from "../../modules/sessions/storage/session-storage";
import { createTestSessionAttachmentStore } from "./session-facets/attachments";

export const createTestSessionJsonlStore = (
	projectionStore: SessionJsonlProjectionStore,
	logRoot: string,
	fileIo: SessionLogFileIo = {},
	testObserver?: SessionJsonlStoreTestObserver,
	attachmentStore: SessionAttachmentStore = createTestSessionAttachmentStore(
		logRoot
	)
): SessionStorage =>
	createSessionJsonlStore(
		projectionStore,
		logRoot,
		attachmentStore,
		fileIo,
		testObserver
	);

/**
 * Opens the authoritative JSONL store over one test database, with the Session
 * logs beside it. Stores opened over the same database path share their logs.
 */
export const openTestSessionStorage = (
	database: SessionDatabase,
	options: Readonly<{
		operationalDatabase?: SessionDatabase;
		snapshotRoot?: string;
		workspaceRoot?: string;
	}> = {}
): SessionStorage => {
	const logRoot = resolveLocalSessionLogRoot(
		(options.operationalDatabase ?? database).$client.filename
	);
	const attachmentStore = createTestSessionAttachmentStore(logRoot);
	return createSessionJsonlStore(
		createDrizzleSessionStore(database, {
			...options,
			attachmentStore,
		}),
		logRoot,
		attachmentStore
	);
};
