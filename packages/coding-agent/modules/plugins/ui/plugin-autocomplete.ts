import type {
	PluginAutocompleteContext,
	PluginAutocompleteProvider,
	PluginAutocompleteProviderFactory,
	PluginAutocompleteProviderOptions,
} from "../public";

const AUTOCOMPLETE_INVALID_TRIGGER_PATTERN = /[\s\p{C}]/u;

export const normalizeAutocompleteTriggerCharacters = (
	options: PluginAutocompleteProviderOptions | undefined
): readonly string[] | undefined => {
	const characters = options?.triggerCharacters;
	if (characters === undefined) {
		return;
	}
	if (!Array.isArray(characters) || characters.length === 0) {
		throw new TypeError("triggerCharacters must be a nonempty character list.");
	}
	const normalized = new Set<string>();
	for (const character of characters) {
		if (
			typeof character !== "string" ||
			[...character].length !== 1 ||
			AUTOCOMPLETE_INVALID_TRIGGER_PATTERN.test(character) ||
			character === "/" ||
			character === "@"
		) {
			throw new TypeError(
				"Each autocomplete trigger must be one printable non-whitespace character other than / or @."
			);
		}
		normalized.add(character);
	}
	return Object.freeze([...normalized]);
};

export const createPluginAutocompleteContext = (
	text: string,
	cursorOffset: number,
	sessionId: string
): PluginAutocompleteContext => {
	const boundedCursor = Math.max(0, Math.min(cursorOffset, text.length));
	const beforeCursor = text.slice(0, boundedCursor);
	const lines = text.split("\n");
	const line = beforeCursor.split("\n").length - 1;
	const column = beforeCursor.length - beforeCursor.lastIndexOf("\n") - 1;
	return Object.freeze({
		column,
		cursorOffset: boundedCursor,
		line,
		lines: Object.freeze(lines),
		sessionId,
		text,
	});
};

export const wrapPluginAutocompleteProviders = (
	base: PluginAutocompleteProvider,
	providers: readonly PluginAutocompleteProviderFactory[]
): PluginAutocompleteProvider =>
	[...providers].toReversed().reduce((current, wrap) => wrap(current), base);
