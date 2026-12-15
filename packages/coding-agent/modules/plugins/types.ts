import type { ToolExecutionMode } from "@wincode/agent-core";
import type {
	PluginCommandArgumentCompletion,
	PluginCommandHandler,
	PluginInputSchema,
	PluginToolCallRenderer,
	PluginToolRegistration,
	PluginToolResultRenderer,
} from "./public";

export type PluginTool = Readonly<{
	description: string;
	exclusiveInBatch?: true;
	executionMode?: ToolExecutionMode;
	handler: PluginToolRegistration<PluginInputSchema>["handler"];
	inputSchema: PluginInputSchema;
	modelName?: string;
	name: string;
	ownsRowShell?: boolean;
	renderCall?: PluginToolCallRenderer;
	renderResult?: PluginToolResultRenderer;
}>;

export type PluginCommand = Readonly<{
	description: string;
	getArgumentCompletions?: PluginCommandArgumentCompletion;
	handler?: PluginCommandHandler;
	name: string;
	statusPanelId?: string;
}>;

/** A published Plugin Tool. `localName` is unique within its Plugin; `name` is what the Agent sees. */
export type PluginToolDescriptor = Readonly<{
	description: string;
	exclusiveInBatch?: true;
	executionMode?: PluginTool["executionMode"];
	handler: PluginTool["handler"];
	inputSchema: PluginTool["inputSchema"];
	localName: string;
	name: string;
	ownsRowShell?: boolean;
	renderCall?: PluginTool["renderCall"];
	renderResult?: PluginTool["renderResult"];
	pluginId: string;
	sourcePath: string;
}>;

export type PluginCommandDescriptor = Readonly<{
	description: string;
	getArgumentCompletions?: PluginCommandArgumentCompletion;
	handler?: PluginCommandHandler;
	name: string;
	statusPanelId?: string;
	pluginId: string;
	sourcePath: string;
	value: string;
}>;
