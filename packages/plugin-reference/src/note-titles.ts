import { MAX_NOTE_TITLE_LENGTH, type NoteTitles } from "./contract/index.ts";

const WHITESPACE_RUN = /\s+/g;

export const noteTitlesOfReference: NoteTitles = {
	titleFor: (text) =>
		text
			.replace(WHITESPACE_RUN, " ")
			.trim()
			.slice(0, MAX_NOTE_TITLE_LENGTH)
			.trimEnd(),
};
