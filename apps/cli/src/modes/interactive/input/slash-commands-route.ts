import type { Keybinding } from "@engineering-runtime/tui";
import type { AppKeybinding } from "../../../core/keybindings.ts";
import { formatKeyText, keyDisplayText } from "../components/keybinding-hints.ts";

export function getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
	if (text === command) {
		return undefined;
	}
	if (!text.startsWith(`${command} `)) {
		return undefined;
	}

	const argsString = text.slice(command.length + 1).trimStart();
	if (!argsString) {
		return undefined;
	}

	const firstChar = argsString[0];
	if (firstChar === '"' || firstChar === "'") {
		const closingQuoteIndex = argsString.indexOf(firstChar, 1);
		if (closingQuoteIndex < 0) {
			return undefined;
		}
		return argsString.slice(1, closingQuoteIndex);
	}

	const firstWhitespaceIndex = argsString.search(/\s/);
	if (firstWhitespaceIndex < 0) {
		return argsString;
	}
	return argsString.slice(0, firstWhitespaceIndex);
}

export function isDaxnutsEasterEgg(model: { provider: string; id: string }): boolean {
	return model.provider === "opencode" && model.id.toLowerCase().includes("kimi-k2.5");
}

export function formatHotkeysMarkdown(
	extensionShortcuts?: Map<string, { description?: string; extensionPath: string }>,
): string {
	const getAppKeyDisplay = (action: AppKeybinding) => keyDisplayText(action);
	const getEditorKeyDisplay = (action: Keybinding) => keyDisplayText(action);

	// Navigation keybindings
	const cursorUp = getEditorKeyDisplay("tui.editor.cursorUp");
	const cursorDown = getEditorKeyDisplay("tui.editor.cursorDown");
	const cursorLeft = getEditorKeyDisplay("tui.editor.cursorLeft");
	const cursorRight = getEditorKeyDisplay("tui.editor.cursorRight");
	const cursorWordLeft = getEditorKeyDisplay("tui.editor.cursorWordLeft");
	const cursorWordRight = getEditorKeyDisplay("tui.editor.cursorWordRight");
	const cursorLineStart = getEditorKeyDisplay("tui.editor.cursorLineStart");
	const cursorLineEnd = getEditorKeyDisplay("tui.editor.cursorLineEnd");
	const jumpForward = getEditorKeyDisplay("tui.editor.jumpForward");
	const jumpBackward = getEditorKeyDisplay("tui.editor.jumpBackward");
	const pageUp = getEditorKeyDisplay("tui.editor.pageUp");
	const pageDown = getEditorKeyDisplay("tui.editor.pageDown");

	// Editing keybindings
	const submit = getEditorKeyDisplay("tui.input.submit");
	const newLine = getEditorKeyDisplay("tui.input.newLine");
	const deleteWordBackward = getEditorKeyDisplay("tui.editor.deleteWordBackward");
	const deleteWordForward = getEditorKeyDisplay("tui.editor.deleteWordForward");
	const deleteToLineStart = getEditorKeyDisplay("tui.editor.deleteToLineStart");
	const deleteToLineEnd = getEditorKeyDisplay("tui.editor.deleteToLineEnd");
	const yank = getEditorKeyDisplay("tui.editor.yank");
	const yankPop = getEditorKeyDisplay("tui.editor.yankPop");
	const undo = getEditorKeyDisplay("tui.editor.undo");
	const tab = getEditorKeyDisplay("tui.input.tab");

	// App keybindings
	const interrupt = getAppKeyDisplay("app.interrupt");
	const clear = getAppKeyDisplay("app.clear");
	const exit = getAppKeyDisplay("app.exit");
	const suspend = getAppKeyDisplay("app.suspend");
	const cycleThinkingLevel = getAppKeyDisplay("app.thinking.cycle");
	const cycleModelForward = getAppKeyDisplay("app.model.cycleForward");
	const selectModel = getAppKeyDisplay("app.model.select");
	const expandTools = getAppKeyDisplay("app.tools.expand");
	const toggleThinking = getAppKeyDisplay("app.thinking.toggle");
	const externalEditor = getAppKeyDisplay("app.editor.external");
	const cycleModelBackward = getAppKeyDisplay("app.model.cycleBackward");
	const copyMessage = getAppKeyDisplay("app.message.copy");
	const followUp = getAppKeyDisplay("app.message.followUp");
	const dequeue = getAppKeyDisplay("app.message.dequeue");
	const pasteImage = getAppKeyDisplay("app.clipboard.pasteImage");

	let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${interrupt}\` | Cancel autocomplete / abort streaming |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy last assistant message |
| \`${followUp}\` | Queue follow-up message |
| \`${dequeue}\` | Restore queued messages |
| \`${pasteImage}\` | Paste image or text from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run bash command |
| \`!!\` | Run bash command (excluded from context) |
`;

	if (extensionShortcuts && extensionShortcuts.size > 0) {
		hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
		for (const [key, shortcut] of extensionShortcuts) {
			const description = shortcut.description ?? shortcut.extensionPath;
			const keyDisplay = formatKeyText(key, { capitalize: true });
			hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
		}
	}

	return hotkeys.trim();
}
