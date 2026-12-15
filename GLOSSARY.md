# Domain Context

## AI Provider and Model selection

These terms describe the shipped SDK and Coding-Agent's Provider SDK-only selection and execution introduced by issue #209 under [ADR-0048](docs/adr/0048-extensible-ai-sdk-providers-and-app-owned-model-selection.md) and [ADR-0049](docs/adr/0049-migrate-coding-agent-to-provider-sdk.md). Connection Provider and Connection below describe retained pre-cutover concepts; neither is a fallback source for current Agent Turns.

**SDK Provider**:
A runtime identity that owns authentication, its known models, and the behavior for invoking them. Several SDK Providers may use the same Model Protocol without sharing an identity. _Avoid_: Connection Provider, Model Protocol

**Provider Model**:
A model identified within an SDK Provider and associated with a Model Protocol. Being known by the SDK does not mean the provider is authenticated or online. _Avoid_: available model

**Provider Model Metadata**:
Supplemental reasoning, cost, context-limit, and prompt-cache facts associated with an exact Provider Model. Metadata may enrich that identity but cannot authorize, discover, or substitute for it. _Avoid_: model policy, availability

**Reasoning Capability**:
A Provider Model's ability to use reasoning behavior; it does not identify a specific effort value. _Avoid_: reasoning effort

**Reasoning Effort**:
A selectable intensity for reasoning that a Provider Model may support. _Avoid_: reasoning capability

**Known Model**:
A Provider Model in the provider's last-known list, including one restored from an offline snapshot. It is distinct from an invocable model and from the identity retained by an old Session. _Avoid_: available model, product allowlist

**Invocable Model**:
A Known Model belonging to a registered Provider with configured authorization and a permitted registration owner. It may still fail at the remote endpoint; invocable does not mean reachable. _Avoid_: online model, historical model

**Provider Registration Owner**:
The trusted Plugin identity and source responsible for a custom SDK Provider in Coding-Agent. A Provider ID alone does not establish this ownership. _Avoid_: Provider ID, Plugin path alone

**Legacy Connection Credential**:
A credential stored for the pre-migration Connection Provider. It is distinct from an SDK credential and is not copied into the SDK CredentialStore. _Avoid_: reusable SDK credential

## Connection Provider

A legacy Connection Provider defined how the CLI authenticated with an AI provider through the pre-SDK Connections path. Current Coding-Agent Agent Turns use SDK Providers and their CredentialStore authorization instead; Connection Providers do not serve as an execution fallback. _Avoid_: SDK Provider

## Connection

A Connection is a credential record for one legacy Connection Provider. It belongs to the pre-SDK Connections subsystem, not the SDK CredentialStore used by ProviderCollection. The issue #209 local cutover neither reads Connection credentials as SDK credentials nor falls back to them. _Avoid_: SDK Credential

**ThinkingLevel**:
Wincode's normalized reasoning selection: `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, or `max`. A Provider Model's declared reasoning metadata
specifies which levels are selectable and maps them to provider-native request
values. An omitted level leaves reasoning at the provider default; explicit `off`
is distinct from that default. _Avoid_: provider effort, reasoning mode, variant

## Model Protocol

The request and stream dialect identified by a Provider Model's `protocolId` and implemented by its SDK Provider. Different SDK Providers may share a protocol without sharing identity. _Avoid_: SDK Provider, Connection Provider

## Prompt Caching

**Provider Prompt Cache**:
A provider-managed reuse of a prompt prefix when a later request presents a matching prefix. Reuse may reduce processing cost or latency, but cached tokens remain part of the model's context window. _Avoid_: context compaction, local transcript cache

**Cached Content Resource**:
A provider-owned, expiring object holding a reusable prompt prefix that later requests can reference. Its tokens still count toward the model's context window. _Avoid_: cache key, Session Context

**Prompt Cache Retention Tier**:
The supported lifetime class selected for a Provider Prompt Cache; availability and duration are specific to a model and its Model Protocol. _Avoid_: context lifetime

**Cache Warming**:
An auxiliary request that replays a Session's cacheable prefix to preserve reuse for later Agent Turns. Its usage contributes to Session cost but does not enter the Session Context or Session Transcript. _Avoid_: retry, compaction

**Session Usage Entry**:
A durable, usage-only item associated with a Session. It contributes to cost reporting without becoming a Session Record, Session Message, or part of the Session Context. _Avoid_: usage message, Session Record

## Session Selection

The last-used Agent, Model, and ThinkingLevel recorded in a session's message
metadata, resolved when a session opens or a turn is sent. Two tiers are recorded
on write and merged on read: the session row holds the session-level choice (the
user's prompt-config selection), and message metadata holds the effective choice
(what a turn actually ran with, including Agent pins). Precedence is per value,
not one ladder: Model and ThinkingLevel merge session row, then message
metadata, then prompt-config refs, while Agent has no session-row tier and
merges message metadata, then prompt-config refs. The next-chat default reads message metadata alone when it
carries a complete pair. Recorded tiers restore leniently: an unusable level is
dropped rather than rejected, while an explicitly requested ThinkingLevel is
validated strictly before it reaches a request. _Avoid_: chat config, latest config

## Session Execution

**Stateful Agent**:
The in-memory runtime of one loaded conversation, including a delegated conversation, across multiple Agent Turns. It can keep running without an open UI, while an idle conversation can be unloaded and later restored from durable history. It owns live conversation state, tool execution, lifecycle events, the transient FIFO of opaque Queued Submissions, and input scheduling. At an explicit idle continuation it selects committed Steering Messages, then Delegation Reports, then Queued Submissions; enqueueing alone never starts a turn. Durable history, composition, attachment preparation, and coding-specific policy remain outside it. _Avoid_: one Agent Turn, Session Store

**Delegated Conversation**:
A separately identified, durable Session created for a Subagent's delegated work, linked to its parent Session and Tool Call. It can continue without a visible UI, be opened to observe its live execution, and accept the user's Submissions through its own Stateful Agent like a parent Session; a successful delegated task is reported only through an acknowledged `submit_result`. _Avoid_: branch of the parent's transcript, transient Subagent execution

**Delegated Task**:
The specific work a parent assigns to a Delegated Conversation, identified independently of that child's Session ID and later user Submissions. Successful completion requires the child to submit its result explicitly; simply ending a turn does not report success. The child conversation may continue afterward. _Avoid_: entire child session, every child turn

**Delegation Report**:
The durable success, failure, or cancellation outcome of one Delegated Task, correlated with its parent Tool Call and child Session. It becomes ordinary parent input at a safe active-turn boundary or an automatic idle continuation; it never interrupts in-flight model or Tool Call work. _Avoid_: user prompt, raw child transcript

**Delegated Task Status**:
The observable state of one assigned task, distinct from whether its child Session is open. A task has one confirmed terminal outcome; after an unclean shutdown, unconfirmed work is marked interrupted and reported without assuming cancellation or success. _Avoid_: child Session lifetime, live stream event

**Delegation Cancellation**:
An explicit tool action the parent Agent may choose to stop one delegated task or all active descendant tasks without aborting its own turn. A user prompt does not itself cancel child work, and cancellation does not delete child Sessions or their history. _Avoid_: automatic cancellation on parent prompt, closing a child Session

**Agent Session**:
The application-level conversation boundary that connects the Stateful Agent to durable session history and coding-specific policies. It owns composition, attachment preparation, durable status and presentation, while projecting the Stateful Agent's transient queue without maintaining a second queue authority. _Avoid_: Stateful Agent, Session storage

**Session SDK**:
The public Coding-Agent interface for creating, reopening, driving, observing, and disposing Agent Sessions. A caller may choose Session capabilities and storage without taking ownership of the Stateful Agent's internal state. _Avoid_: Subagents runtime, raw Session object

**Session Bundle**:
A portable directory containing one Session's validated JSONL history and its referenced attachment bytes. It preserves historical identities but carries no credentials, trust, or execution permission; the destination must provide compatible Agent and Provider configuration. _Avoid_: SQLite snapshot, Session backup

**Session Host**:
The application-level composition that opens one Session and connects its Stateful Agent to the Session Capabilities assembled for it. Its lifetime is independent of which conversation the UI displays; it may release an idle runtime without deleting durable history. _Avoid_: UI view, Session Store, Stateful Agent

**Session Capabilities**:
The lazy accessors a Session Host reads for one Session: its configuration, ProviderCollection factory, Agent registry, Session Host Manager, Plugin runtime, Session Compaction module and settings, Skill catalog, turn tools, and Session SDK operations. Session storage is not one of them: a composition root resolves the facets and hands each host module the one it uses. An assembly resolves them; a Host reads one when the work that needs it runs. _Avoid_: capability bag, Session Services

**Session Services**:
The mode-, process-, or view-scoped assembly of what a Session Host runs on: the Plugin runtime they may close or only borrow, the durable Session storage it resolved, the Session Capabilities a Host reads lazily, and the Session SDK bound to them. They are not owned by any one Session, close only the resources they created, and never become a second Session writer. _Avoid_: Session Host, Session Environment, application runtime, capability bag

**Session Writer**:
The single live authority to write one Session ID, even when both delegation and a user submit input to it. Multiple callers may send commands through that authority, but another writable runtime for the same Session ID cannot run concurrently. _Avoid_: one input source, Session Lease, workspace writer

**Session Command**:
A request to change a Session, including prompting, steering, interruption, compaction, or overflow recovery. The Stateful Agent orders live execution; the coding application coordinates maintenance and persistence with it. _Avoid_: event, background task

**Compaction Intent**:
What one compaction request asks for: its trigger and its focus, as distinct from the messages it runs over and the Provider Model selection used to generate its summary. The Session Compaction module admits a request that carries the intent already in flight and refuses one that carries another, so no caller is answered with another caller's entry while two threshold passes, which share an intent, still meet in one operation. _Avoid_: compaction request, compaction options

**Compaction Plan**:
The deterministic structural decision for one compaction: its durable boundary, newly covered content, retained Session Context, and summary recipe. It is distinct from Compaction Intent (what the caller asks for) and Compaction Summary (the resulting handoff text). _Avoid_: Compaction Intent, Compaction Summary

**Overflow Recovery**:
The one recovery a context-overflow refusal buys for the Agent Turn it ended: the Agent Session compacts eligible history through that turn's original user message, sanitizes the interrupted turn, then continues the resulting Session Context without appending another user message. The attempt stays keyed to the original message, so its continuation cannot chain another recovery and no new send can reset it. _Avoid_: retry, resend

**Provider-Reported Context Overflow**:
A successfully completed Provider Model Step whose reported input-token count exceeds the effective context window resolved for the selected model. It differs from a context-overflow refusal, which the Provider rejects before success. _Avoid_: silent overflow

**Live Session Snapshot**:
The immutable application-facing view of one Stateful Agent's current conversation and transient execution state, including the core-owned uncommitted Submission queue and committed Steering Message status. Observers receive it from the live owner, never from persisted history alone. _Avoid_: Session Snapshot, Stored Session History, state dump

**Stored Session History**:
The committed Session Records and compactions read from storage without opening a Session Host, including the durable status needed to reconcile accepted-but-unread Steering Messages. It excludes in-flight output and transient state, and reading it grants no authority to run Session Commands. _Avoid_: Live Session Snapshot, live transcript, session owner

**Session Fork**:
Một Session độc lập được tạo từ lịch sử hợp lệ của một Session nguồn tại checkpoint được chọn. Nó không kế thừa công việc đang chạy, nghĩa vụ xử lý input của nguồn hoặc tác động lên workspace. _Avoid_: Delegated Conversation, nhánh trong cùng Session

**Session Rewind**:
Thao tác tạo một Session Fork tại checkpoint cũ rồi chuyển người dùng sang Session mới, giữ nguyên lịch sử Session nguồn. Nó không hoàn tác file hoặc chạy lại Tool Calls. _Avoid_: rollback workspace, cắt transcript

**Inherited Session History**:
Phần lịch sử một Session Fork kế thừa từ nguồn, khác với nội dung và chi phí phát sinh trong Session mới. Nó là ngữ cảnh hội thoại, không phải hàng đợi hay nghĩa vụ giao nhận input của nguồn. _Avoid_: pending Steering Lane, new usage

**Session Catalog**:
The local Sessions one workspace holds, used to list and open them: identity, title, pin, model, and last-activity metadata. It is distinct from Stored Session History, which is the contents of one Session, and it never carries a transcript. _Avoid_: Session Store, session list cache

**Session Log**:
The append-only JSONL file that is the canonical source of one Session's records, metadata, history events, and Plugin entries. It is distinct from the **Session Projection**, the rebuildable SQLite view queried for pages and statistics: a committed log entry survives a projection failure, and a projection is always caught up from the log, never the other way round. `SessionLog` is the module that appends, verifies, reconciles, and quarantines this file. _Avoid_: session storage, Session Store, SQLite history

**Active Leaf**:
The history entry a Session currently continues from, or none when it continues from the root. Moving it selects a different line of history without removing any entry. _Avoid_: latest message, log head

**Selected Path**:
The line of history entries from the root to the Active Leaf. Entries on sibling branches stay in the Session but are not on this path, even when they were committed earlier. _Avoid_: log prefix, full history

**Session Log Derivation**:
Building a new, independent Session Log from one path through a source Session's history. The path may end at the Active Leaf or at another chosen entry. A Session Fork and a branch-scoped Session Bundle each begin with one. _Avoid_: log copy, prefix copy, Session Log migration

**Read Point**:
A minted marker naming the exact log prefix a cursor read promises to return. Reading at a read point deliberately does not catch the projection up to the log head; a rebuild, deletion, or replacement that invalidates the marker reports `cursor_expired` instead of returning another point's page. It is distinct from **head**, which is the current end of the log and the target of every read without a cursor. _Avoid_: cursor position, snapshot version

**Prompt History**:
A workspace-wide record of the prompts already sent, used for composer recall. It carries no `sessionId`, survives a projection rebuild, and is therefore not part of any one Session's history. _Avoid_: Session Context, Session Transcript, chat history

**Session Transcript**:
The ordered messages a session presents to the user. A steered Submission enters the Transcript when its durable record is committed, before the Agent Turn processes it; an unsteered Queued Submission does not. Compaction summaries stay out of the Transcript even when they are part of the Session Context. _Avoid_: chat history, display messages, message log

**Session Context**:
The messages a session sends to the model for its next Agent Turn. It is derived from the Session Transcript through compaction and interruption sanitation, so the two can differ. _Avoid_: active messages, prompt history, context window

**Agent Turn Execution**:
One run of an Agent Turn with its identity, model selection, live view and turn-scoped capabilities. A delegated execution belongs to its own Stateful Agent and Delegated Conversation, retains its parent Turn and Tool Call linkage, and does not share the parent's model context. _Avoid_: conversation runtime, current turn

**Session View State**:
The live, transient projection of one Agent Turn Execution for its conversation's UI. It is distinct from the Session Record and from another execution's view, including the parent execution of a delegated conversation. _Avoid_: streaming state, live buffer

**Execution Registry**:
The Agent Session's record of the Agent Turn Executions it must not forget yet and of the callers waiting for one to end. It owns only what the Live Session Snapshot cannot carry: an execution retained after its live removal so terminal persistence still finds it, and the waiters parked on that execution's end. It is not a second authority over what is running; the Snapshot remains that. _Avoid_: execution queue, run state

**Submission**:
An input unit admitted by a session: user-authored text, attachments, pasted text, explicit Skill intent, or a Custom Command invocation with its expanded prompt. _Avoid_: message, request

**Queued Submission**:
A busy session's accepted Submission that has not started a turn or been steered. The Stateful Agent holds its opaque application-prepared payload; it remains uncommitted, retains its composition, can be Recalled, and is process-local rather than replayed after restart. _Avoid_: queued prompt, pending message, backlog item, Steering Message

**Submission Queue**:
The Stateful Agent-owned FIFO of uncommitted Queued Submissions, projected in the Live Session Snapshot. `prompt()` always admits a new input and never steers; `steer()` reserves exactly the oldest item for application commit and removes it only after durable success. Unsteered work follows the existing drain/Recall policy; committed Steering Messages keep priority, and Delegation Reports precede unsteered Queued Submissions. The application requests continuation; queue admission alone does not run a turn. Committed Steering Messages cannot be recalled. _Avoid_: message queue, follow-up list, outbox

**Recall**:
Withdrawing uncommitted Queued Submissions back into the composer in order, restoring their composition instead of running them. Recall never removes or changes a committed Steering Message. _Avoid_: dequeue, withdraw, unsend, retract, delete

**Steer**:
A no-argument session command that reserves exactly the oldest Queued Submission, if one exists, for the application to commit as a distinct durable user message. The Stateful Agent removes it only after commit success; a failed commit leaves it at the FIFO head, and Recall waits for the commit decision. With no queued Submission it accepts no message; it never accepts replacement text or an arbitrary message payload. _Avoid_: auto-steer, direct-text steer, promote-only

**Steering Message**:
A durable user Session Record created when `steer()` accepts a Queued Submission. Its message and Submission identities remain stable while it is pending, processed, failed, or deliberately retried; a committed message is not Recall-able. _Avoid_: transient interjection, lane-only message, mid-turn message

**Steering Lane**:
The FIFO order of committed Steering Messages awaiting processing at a safe Model Step boundary or a later execution. Their durable pending or failed status is observable and survives restart reconciliation; a failed head blocks later pending messages until deliberate retry, never blind replay. _Avoid_: transient steering queue, interjection lane

## Agent Session API

**Agent Continuation**:
The resumption of an idle Agent Session without a caller-supplied Submission. The Stateful Agent selects committed pending Steering Messages first, then Delegation Reports, then uncommitted Queued Submissions; with no waiting input, the application may resume only from a last user message or a complete retained Tool Call result. It appends no duplicate user message and does not rerun completed tools. Incomplete Tool Calls/results and other context endpoints are rejected. Overflow recovery uses this context-only path after compaction. _Avoid_: retry, resend, new prompt

## Language

**Project trust**:
A user-owned decision that permits Wincode to load protected configuration and resources supplied by a project. It authorizes resource loading, not process isolation. _Avoid_: project permission, sandbox

**Session trust decision**:
A Project trust decision that applies only to the running Wincode process — every Agent Session inside it — and is never written to the trust file. It outranks saved decisions when Wincode reloads resources, and saving a persisted decision replaces it. _Avoid_: temporary permission, per-session trust

**Diagnostic Log**:
A persistent, non-user-facing record of Wincode runtime diagnostics. It is distinct from Execution Mode output, CLI Command output, and the JSON Event Stream. _Avoid_: CLI output, protocol event, session transcript

**Wincode CLI**:
The user-facing command-line entry point for the Coding-Agent Application. A bare invocation selects Interactive Mode; `--mode` or `-m` selects another Execution Mode by its full name, and `--prompt` or `-p` supplies one-shot input. It does not own Agent or Session state. _Avoid_: Wincode TUI, command dispatcher

**Coding-Agent Application**:
The user-facing Wincode application that runs an Agent through Interactive, Print, JSON, or RPC Mode. It owns application lifetime and active conversation runtimes independently of the currently displayed view; Stateful Agents own their respective live state. _Avoid_: Wincode TUI, CLI package, agent core

**Resource Reload**:
An Interactive Mode operation that re-resolves Project trust and refreshes configuration-backed resources and Plugin runtimes while Session Hosts are idle. Context files are read for the next Agent Turn; compiled-in keybindings remain fixed for the process. _Avoid_: process restart, hot patch

**Plugin**:
A Coding-Agent module that contributes executable behavior through the public PluginAPI. A Plugin may be built into Wincode or explicitly loaded from a user-chosen file; registration alone does not expose a tool to an Agent. _Avoid_: extension, Skill, MCP Server

**PluginAPI**:
The common contract through which built-in and file-loaded Plugins contribute tools, commands, and lifecycle behavior, and Interactive Plugins override the focused composer's Model and ThinkingLevel for future Submissions without replacing the selected Agent. A Plugin's Identifier owns its registered contributions across factory, Session, and Agent Turn scopes. _Avoid_: built-in-only registry, file-only extension API

**Plugin UI**:
A user-facing presentation or interaction contributed by a Plugin through the Coding-Agent Application. It is distinct from the Plugin's executable tools and from the Session content it presents. _Avoid_: Plugin-owned terminal, Plugin application

**Plugin UI Contribution**:
Plugin UI that a Plugin sets once and Wincode keeps showing for the rest of the Plugin Session, such as a status, widget, or composer editor. It survives leaving and reopening the Session view. _Avoid_: Plugin UI Request, view state

**Plugin UI Request**:
A host-mediated request to present an interactive Plugin UI and optionally return a user result. Its lifetime is distinct from the Agent Turn that triggered it. _Avoid_: Agent input, Agent Turn

**Built-in Plugin**:
A Plugin bundled with Wincode and registered by the application as part of its shipped behavior. _Avoid_: file-loaded Plugin

**File-loaded Plugin**:
A Plugin whose module Wincode loads only from an explicitly enabled file path; it runs with Wincode's process privileges. _Avoid_: extension

**MCP Plugin**:
The built-in Plugin that connects configured MCP Servers and adapts their tools to the Agent tool contract. An MCP Server is a managed resource, not a Plugin. _Avoid_: MCP server plugin

**MCP Server**:
A configured MCP endpoint or process that supplies tools through the MCP protocol. Its configuration and connection are managed by the MCP Plugin. _Avoid_: MCP Plugin

**Plugin Identifier**:
The stable identity declared by a built-in or file-loaded Plugin. It identifies ownership of tools, commands, diagnostics, and lifecycle across Sessions; a file path is only a loading location. _Avoid_: filename, display label

**Execution Mode**:
A user-facing way to run the Coding-Agent Application. Each mode chooses input, output, and process lifecycle but does not own Session state. _Avoid_: Coding Mode, agent loop

**Interactive Mode**:
The terminal interface through which users conduct Wincode sessions. It is the default mode of a bare `wincode` invocation. _Avoid_: Wincode TUI, TUI application, CLI

**Print Mode**:
A one-shot mode that opens or creates one One-Shot Session, accepts exactly one Submission from CLI input, and streams human-readable assistant text to stdout. It waits while delegated tasks run; an idle child still awaiting an explicit report ends the invocation with an error, leaving its Session available to reopen. _Avoid_: text mode, batch mode

**JSON Mode**:
A one-shot mode that opens or creates one One-Shot Session, accepts exactly one caller Submission, and emits structured Agent Turn events as JSONL rather than JSON-RPC frames. It identifies child events by Session; an idle child still awaiting an explicit report ends the invocation with an error. _Avoid_: JSON-RPC mode, RPC

**One-Shot Session**:
The durable Session opened or created for one Print Mode or JSON Mode invocation. It accepts one caller Submission and persists afterward; active delegated tasks must settle before exit, while an idle task awaiting a result remains persisted and causes an explicit error rather than automatic replay. _Avoid_: ephemeral session, batch session

**Invocation Selection**:
The Agent, Model, and ThinkingLevel resolved for one Print Mode or JSON Mode invocation. Explicit CLI selectors override a Session Selection; omitted selectors restore it or use configuration, and creating a One-Shot Session requires complete resolution before its first record. _Avoid_: command-line config, request selection

**JSON Event Stream**:
The ordered public Agent Turn events emitted by JSON Mode as JSONL, including identified child-Session events and terminal outcomes for delegated work. It uses the same event vocabulary as RPC Mode but has no JSON-RPC envelopes, commands, or state notifications. _Avoid_: raw Live Session Snapshot, JSON-RPC stream

**RPC Mode**:
A long-lived JSON-RPC 2.0/JSONL Execution Mode with one active Session as the default command and realtime event target. Switching the active Session changes the client's view without stopping other running conversations; a child can be opened and used like a parent, while input/steering semantics remain the same as Interactive Mode. _Avoid_: JSON Mode, one-runtime-per-process RPC

**CLI Command**:
A user-invoked operation that is not an Execution Mode, such as help, version, or a future administrative command, dispatched by Wincode CLI. It may complete without running an Agent. _Avoid_: Execution Mode, Built-in Command, slash command

**Line Range**:
A 1-indexed, inclusive selection of consecutive lines in a text file. Multiple
Line Ranges in one ordered selection collapse when they overlap or are adjacent.
_Avoid_: line slice, offset window

**Line Range Selector**:
The optional part of a Read Tool target that names one or more Line Ranges.
When a complete target also names an existing literal file, the literal file
takes precedence over interpreting its suffix as a Line Range Selector.
_Avoid_: pagination, read offset

**Line Range Edit**:
An Edit Tool operation that replaces or deletes one Line Range. Its replacement
content is independent of the number of selected lines.
_Avoid_: multiline edit, line slice edit

**Range Revision**:
A compact proof of the complete content of one Line Range at observation time.
It becomes stale when any line inside that range changes, but is unaffected by
changes outside the range. _Avoid_: endpoint hash, file version

**File Version**:
A content-derived identifier for one complete state of a file. Reads of unchanged
content return the same File Version; an Edit Tool operation uses it to identify
the snapshot on which its addresses and observations were based.
_Avoid_: tag, revision counter, read ID

**File Snapshot**:
The exact content of a file identified by a File Version and retained so an
Edit Tool operation can interpret addresses from an earlier observation.
_Avoid_: backup, current file

**Seen Lines**:
The complete file lines actually returned to an Agent for one File Snapshot.
Lines omitted or truncated from tool output are not Seen Lines.
_Avoid_: requested lines, readable lines

**File Observation**:
A session-scoped association between a canonical file identity, one File Version,
and the Seen Lines returned from that version. It records what an Agent observed,
not merely what the Read Tool accessed. _Avoid_: File Snapshot, read result

**Edit Mode**:
A named Edit Tool strategy with its own addressing and verification contract.
Choosing an Edit Mode changes how a target is identified and validated, not the
user-visible intent to modify content. _Avoid_: edit type, fallback level

**Edit Hunk**:
One contiguous replacement, deletion, or insertion within an Edit Tool
operation. Multiple Edit Hunks in one operation are resolved before any is
applied. _Avoid_: edit, diff chunk

**Edit Section**:
The path, File Version, and ordered Edit Hunks for one file in a multi-file
Edit Tool operation. _Avoid_: file patch, patch file

**Full Diff Artifact**:
The complete human-readable diff of an Edit Tool operation, retained outside
inline tool output when that output would exceed its display budget. It supports
audit and continuation, not verification or rollback. _Avoid_: File Snapshot,
recovery artifact

**Recovery Artifact**:
An immutable manifest and retained original content used to reconcile paths left
unresolved by a failed multi-file mutation. It remains pinned until reconciliation
or explicit destructive discard. _Avoid_: Full Diff Artifact, File Snapshot

**Unresolved Recovery**:
A persistent workspace state created when a mutation cannot prove that every
affected path was committed or restored. Coding-tool mutations of those paths
remain blocked until explicit reconciliation or destructive discard.
_Avoid_: failed edit, stale lock

**Built-in Command**:
A fixed UI control the CLI ships with, dispatched by kind to an adapter
(`/new`, `/models`, `/exit`). It is not a user-message Submission. _Avoid_: Command, slash command

**Custom Command**:
A user-defined prompt template whose invocation expands once into Submission content through shared input preparation. Its expanded prompt remains part of the Submission when queued or steered and is not re-executed during delivery or retry. _Avoid_: Command, slash command

**Plugin Command**:
A user-facing command supplied by a Plugin. It invokes executable behavior from an explicit Interactive Mode command selection rather than expanding into a Submission. _Avoid_: Custom Command, Agent tool

**Skill**:
A named set of instructions that augments an Agent for one Agent Turn. Skill context is untrusted and turn-scoped; explicit Skill instructions have higher authority than Agent-loaded Skill instructions, but neither can override Wincode safety, direct user intent, or Project Instructions. A Skill is instruction content, not a Plugin. _Avoid_: Agent, session mode, Custom Command

**Skill Activation**:
The selection of a Skill for the current user turn. Activation does not persist to later turns. _Avoid_: Skill installation, session Skill

**Project Instruction**:
Repository-provided guidance associated with the active workspace and loaded for an Agent Turn with source provenance. Farther-ancestor sources precede nearer sources, and the nearer source takes precedence. Project Instructions rank below active Agent instructions and above Skill instructions; they cannot override Wincode safety or direct user intent. _Avoid_: treating repository text as unrestricted authority

**Instruction Source Precedence**:
The ordering used to combine multiple Project Instruction sources: a farther ancestor precedes a nearer source, and the nearer source takes precedence. It does not determine authority between Project Instructions and other instruction categories.

**Instruction Authority**:
The fixed precedence between instruction categories: Wincode safety, direct user intent, active Agent instructions, Project Instructions, explicit Skill instructions, then Agent-loaded Skill instructions. Lower-authority context cannot override higher-authority context.

**Agent**:
A named AI behavior that can lead a session, execute a delegated task, or
both. Its role and tool selection are separate concerns. _Avoid_: Coding Mode,
persona

**Agent Turn**:
One Primary Agent or Subagent processing one input through any number of Model
Steps and Tool Calls until completion, failure, or cancellation. _Avoid_: request,
run, chat turn

**Interrupted Agent Turn**:
An Agent Turn whose execution stopped before completion, failure, or cancellation.
Its committed Session Records remain, and retrying creates a new Agent Turn.
_Avoid_: resumable turn, partial Session

**Model Step**:
One model invocation within an Agent Turn. _Avoid_: Agent Turn, iteration

**Tool Call**:
One request by an Agent to invoke a tool, together with its resulting completion,
rejection, or failure. _Avoid_: command, action

**Agent Identifier**:
The stable identity of one Agent, used to select and correlate that Agent across configuration, tool selection, and Agent Turns. It is distinct from an Agent Turn and from a display label.
_Avoid_: display name

**Agent Turn Identifier**:
The identity of one Agent Turn, used to correlate its live execution and emitted events. Retrying creates a new Agent Turn Identifier.
_Avoid_: Session Identifier

**Tool Call Identifier**:
The identity of one Tool Call within an Agent Turn, used to connect its request, outcome, event, and durable result. It is distinct from the tool name.
_Avoid_: tool name

**Model Step Identifier**:
The identity of one Model Step within an Agent Turn. It distinguishes separate model invocations in the same turn.
_Avoid_: Agent Turn Identifier

**Model Identifier**:
The `modelId` within a Provider Model. A selection pairs it with its exact `providerId`; that pair remains authoritative for invocations and historical Session records.
_Avoid_: provider-wide model alias, model capability

**Session Identifier**:
The identity of one durable conversation Session, whether primary, delegated, interactive, or one-shot. It identifies that Session's history and single-writer authority, not a particular live runtime instance. _Avoid_: Agent Turn Identifier, Delegated Task ID

**Session Message Identifier**:
The identity of one user or assistant message tracked by a session and referenced by session operations such as compaction.
_Avoid_: Tool Call Identifier

**Submission Identifier**:
The stable identity assigned when a Session admits one Submission. It follows that Submission through queue admission, durable steering, model processing, and deliberate retry, and is distinct from the Session Message Identifier and transport request identifier. _Avoid_: RPC request identifier, queued-only identifier, lane-local identifier

**Session Record Identifier**:
The identity of one committed durable Session Record. It is distinct from the Session, its messages, and the Agent Turn that produced it.
_Avoid_: Session Identifier

**Steering Status**:
The committed processing lifecycle of a Steering Message. Acceptance and notifications of delivery, processing, or failure follow the corresponding successful store commit; failed input keeps its identity and blocks later messages until deliberate retry. _Avoid_: queue admission, transient turn status

**Attachment Identifier**:
The identity of externally stored content referenced by a Session. It identifies the attachment content, not its filename or workspace path.
_Avoid_: filename, blob key

**Compaction Identifier**:
The identity of one compaction summary associated with a Session. It links the summary to its predecessor and covered messages.
_Avoid_: summary text

**Workspace Identifier**:
The identity of a workspace scope that owns Sessions and their attachments.
_Avoid_: workspace path

**MCP Snapshot Identifier**:
The identity of one transient MCP tool catalog snapshot. It determines whether a tool execution still uses a current catalog.
_Avoid_: MCP server name


**Agent Turn Event**:
A transient fact from a running Agent Turn, such as tool progress, which may be observed before its corresponding Session Record is committed. It is not itself a durable record or proof that an operation can be replayed after restart. _Avoid_: persisted event, Session Record

**Session Record**:
The durable representation of committed Session content and lifecycle
outcomes. Token deltas and other incomplete Agent Turn Events are not Session
Records. _Avoid_: stream chunk, event log

**Attachment Reference**:
A durable Session content part that identifies externally stored content by its Attachment Identifier and metadata, without carrying attachment bytes.
_Avoid_: File Mention, expanded attachment, file-content message

**File Mention**:
A workspace-scoped reference to a file or directory whose bounded content is retained with the Session and can be expanded into model context.
_Avoid_: Attachment Reference, arbitrary filesystem path

**Operational Failure**:
An expected failure during an Agent Turn, represented with a stable code, source,
and retry disposition. It is distinct from an invariant violation in Wincode
code. _Avoid_: exception, provider error

**Built-in Agent**:
An Agent owned and shipped by Wincode. Built-in Agents have reserved names and
cannot be replaced by user configuration. _Avoid_: Default Agent, system agent

**Configured Agent**:
An Agent defined by a user through Wincode configuration. _Avoid_: Custom Agent,
user agent

**Agent Role**:
An Agent's eligibility: `primary`, `subagent`, or `all`. The `all` role means the
Agent is eligible for both primary and delegated work; it does not change which
tools are selected. _Avoid_: Agent mode, access level

**Primary Agent**:
An Agent eligible to lead the active session and be selected by the user.
Agents with the `primary` or `all` role are Primary Agents. _Avoid_: Main Agent

**Subagent**:
An Agent eligible to execute work delegated by another Agent. Agents with the
`subagent` or `all` role are Subagents. _Avoid_: Child agent, secondary agent

**Capability Ceiling**:
An optional upper bound on the tools a new delegated Session may use, supplied by Agent configuration or a parent Plugin and fixed when that Session is created. It restricts the child's own tool selection. _Avoid_: delegated authorization, parent policy

**Tool Selection**:
The set of tools exposed to an Agent for a turn. Selection determines which tools the Agent can choose; it is distinct from their input validation, resource limits, and process privileges. _Avoid_: Plugin enablement, resource profile

**Plugin Tool**:
An Agent-callable operation supplied by a built-in or file-loaded Plugin. Registration makes it eligible for selection in an Agent Turn; file-loaded Plugin code runs with Wincode's process privileges. _Avoid_: Plugin Command, Plugin Resource

**Registration Scope**:
The lifetime in which a Plugin Tool or Plugin Command registration applies: factory, Session, or Agent Turn. A narrower scope overrides a wider one for the same Plugin. _Avoid_: registration phase, layer

**Tool Mask**:
A Plugin's withdrawal of its own Plugin Tool within one Registration Scope. The tool remains registered in wider scopes, and its name still belongs to that Plugin. _Avoid_: tool deletion, tool denial

**Coding Tool Catalog**:
The set of coding tools the application knows how to describe and execute.
Agent configuration selects which catalog tools are exposed for a turn. _Avoid_:
Runtime Tool Registry, permission allowlist

**Runtime Tool Registry**:
The definition-only collection of Tool Definitions recognized by the Agent
Runtime; it carries no executor. The Coding-Agent Application composes selected
catalog tools as Resolved Tools for each Agent Turn. _Avoid_: Coding Tool Catalog,
executable registry

**Application Tool Registry**:
The application composition point that selects registered Plugin Tools and
native capabilities, such as Skill Activation, for an Agent Turn. Membership
alone does not expose a tool to the Agent; turn composition applies the relevant
selection and capability ceiling. _Avoid_: Runtime Tool Registry, PluginAPI

**Resolved Tool**:
A tool definition and executable path composed for an Agent Turn. A Resolved Tool
is available to the Agent and executes when selected, subject to input validation,
resource limits, and the process's operating-system privileges. _Avoid_: approved
tool, raw executor

## Tool Resource Profile

A named execution budget for local coding tools. The standard profile is the
normal bounded posture; elevated profiles permit larger bounded inspection,
search, execution, and preview results without changing process privileges.

## Prompt Composition

**Prompt Composition**:
The domain process that composes provider-neutral System Prompt content for one Agent Turn from resolved Agent guidance, Project Instructions, environment, and selected tool descriptions. It is not the System Prompt artifact or the metadata describing its composition.
_Avoid_: Prompt Assembly, prompt text, system message

**System Prompt**:
The provider-neutral instruction content supplied to the model in the system role for one Agent Turn. It excludes turn-scoped Skill context, tool schemas or executors, and Prompt Composition metadata or diagnostics.
_Avoid_: Prompt Composition, Skill context, system message

**Prompt Composition Pipeline**:
The orchestration boundary that prepares resolved context and coordinates Prompt Composition for an Agent Turn. It is not the System Prompt artifact or an individual block renderer.
_Avoid_: System Prompt, prompt renderer, Agent Turn

**Compaction Prompt**:
The instruction content used to summarize completed Session Records for a later Agent Turn. It is separate from the System Prompt and does not become part of the coding Agent's turn-scoped instructions.
_Avoid_: System Prompt, session instructions

**Compaction Summary**:
A concise handoff of the user's goal, constraints, completed/current/blocked work, decisions, next steps, critical context, and relevant files, derived from the messages selected for compaction. It helps a later Agent Turn continue the work; message coverage and compaction boundaries are separate metadata.
_Avoid_: summary text, compacted transcript
