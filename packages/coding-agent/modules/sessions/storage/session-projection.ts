import type { FileObservationStore } from "@/modules/tools";
import type { SessionId } from "@/shared/identifiers";

/**
 * The maintenance seam between Session facets and the rebuildable SQLite
 * projection. It is not a Session facet; only the storage implementation
 * depends on it.
 *
 * Session writes are deliberately absent: rows change only by projecting
 * authoritative log entries. Raw row readers are absent too: Session reads go
 * through ProjectedSession, which binds each operation to head or a Read Point
 * before returning data to facet orchestration.
 */
export type SessionProjection = {
	deleteSession: (sessionId: SessionId) => Promise<void>;
	fileObservationStore?: FileObservationStore;
	resetSessionData: () => Promise<void>;
};
