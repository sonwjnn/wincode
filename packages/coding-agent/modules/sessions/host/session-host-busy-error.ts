import type { SessionId } from "@/shared/identifiers";
import type { SessionAdmissionBlocker } from "./session-admission";

export type SessionHostAction =
	| "context-edit"
	| "delete"
	| "export"
	| "fork"
	| "navigation"
	| "open"
	| "reload"
	| "work";

export type SessionHostBusyReason =
	| SessionAdmissionBlocker
	| "active"
	| "closing"
	| "error"
	| "storage";

const ACTIONS: Readonly<
	Record<SessionHostAction, Readonly<{ action: string; subject: string }>>
> = {
	"context-edit": { action: "edit this Session's Context", subject: "it" },
	delete: { action: "delete this Session", subject: "it" },
	export: { action: "export this Session", subject: "it" },
	fork: { action: "fork this Session", subject: "it" },
	navigation: { action: "navigate Session history", subject: "this Session" },
	open: { action: "open this Session", subject: "it" },
	// A reload concerns every Session, so any of them may be the reason.
	reload: { action: "reload resources", subject: "a Session" },
	work: { action: "start Session work", subject: "this Session" },
};

const describeReason = (
	reason: SessionHostBusyReason,
	subject: string
): string => {
	switch (reason) {
		case "active":
			return `${subject} has active or pending work. Wait for active turns and Plugin tasks to finish, then try again`;
		case "closing":
			return `${subject} is closing`;
		case "error":
			return `${subject} has an unresolved error`;
		case "exclusive":
			return `${subject} is being deleted, exported, forked, edited, or navigated`;
		case "opening":
			return `${subject} is opening`;
		case "reload":
			return "resources are reloading";
		case "shutdown":
			return "Wincode is shutting down";
		case "storage":
			return `${subject} has an unresolved storage problem`;
		case "work":
			return `${subject} is still accepting a message or other work`;
		default:
			return reason satisfies never;
	}
};

/** Refuses an operation because of what else is running. It changed nothing. */
export class SessionHostBusyError extends Error {
	readonly code = "session_busy" as const;
	readonly reason: SessionHostBusyReason;
	/** Absent for a reload, which concerns every Session. */
	readonly sessionId: SessionId | undefined;

	constructor(
		action: SessionHostAction,
		reason: SessionHostBusyReason,
		sessionId?: SessionId
	) {
		const description = ACTIONS[action];
		super(
			`Cannot ${description.action} while ${describeReason(reason, description.subject)}.`
		);
		this.name = "SessionHostBusyError";
		this.reason = reason;
		this.sessionId = sessionId;
	}
}
