import { buildSessionContext, type ExtensionAPI, type ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AutocompleteItem, Component } from "@mariozechner/pi-tui";
import { Box, Key, matchesKey, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const STORE_VERSION = 1;
const STORE_RELATIVE_PATH = ".pi/context-capsules.json";
const CUSTOM_MESSAGE_TYPE = "context-capsule";
const REDACTION_PLACEHOLDER = "[REDACTED BY /capsule]";

const CAPSULE_SUBCOMMANDS: AutocompleteItem[] = [
	{ value: "new", label: "new", description: "Create a capsule from the current conversation context" },
	{ value: "launch", label: "launch", description: "Launch a saved capsule in a clean new session" },
	{ value: "list", label: "list", description: "List and preview saved capsules" },
	{ value: "edit", label: "edit", description: "Edit an existing capsule" },
	{ value: "delete", label: "delete", description: "Delete a saved capsule" },
	{ value: "status", label: "status", description: "Show capsule store and session status" },
	{ value: "help", label: "help", description: "Open the interactive capsule menu" },
];

type Pane = "context" | "capsule";
type PreviewAction = "back" | "launch" | "edit" | "delete";

interface CapsuleStore {
	version: 1;
	capsules: Capsule[];
}

interface Capsule {
	id: string;
	title: string;
	body: string;
	createdAt: string;
	updatedAt: string;
	source: {
		cwd: string;
		sessionFile?: string;
		leafId?: string | null;
		selectedItemCount: number;
	};
}

interface ContextGroup {
	id: string;
	order: number;
	kind: "context" | "turn";
	messages: AgentMessage[];
}

interface ContextItem extends ContextGroup {
	title: string;
	subtitle: string;
	preview: string;
	estimatedTokens: number;
}

interface CapsuleSelectionResult {
	applied: boolean;
	selectedItems: ContextItem[];
}

interface SecretFinding {
	label: string;
	count: number;
}

export default function (pi: ExtensionAPI) {
	pi.registerMessageRenderer(CUSTOM_MESSAGE_TYPE, (message, { expanded }, theme) => {
		return renderCapsuleMessage(message, expanded, theme);
	});

	pi.registerCommand("capsule", {
		description: "Create, manage, and launch context capsules",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const normalized = prefix.trimStart().toLowerCase();
			if (normalized.includes(" ")) return null;
			const completions = CAPSULE_SUBCOMMANDS.filter((item) => item.value.startsWith(normalized));
			return completions.length > 0 ? completions : null;
		},
		handler: async (args, ctx) => {
			const [subcommand] = args.trim().split(/\s+/, 1);

			switch ((subcommand ?? "").toLowerCase()) {
				case "new":
					await createCapsule(ctx);
					return;
				case "launch":
					await launchCapsule(ctx);
					return;
				case "list":
				case "preview":
					await listCapsules(ctx);
					return;
				case "edit":
					await editCapsule(ctx);
					return;
				case "delete":
				case "remove":
					await deleteCapsule(ctx);
					return;
				case "status":
					await showStatus(ctx);
					return;
				case "help":
				case "":
					await showCapsuleMenu(ctx);
					return;
				default:
					ctx.ui.notify(`Unknown /capsule command: ${subcommand}. Use /capsule for the menu.`, "warning");
			}
		},
	});
}

function renderCapsuleMessage(message: { content?: unknown; details?: unknown }, expanded: boolean, theme: any): Component {
	const details = message.details as { capsuleId?: string; capsuleTitle?: string } | undefined;
	const body = extractCapsuleMessageBody(message.content);
	const title = details?.capsuleTitle ?? extractCapsuleMessageTitle(message.content) ?? inferTitle(body) ?? "Context capsule";
	const preview = truncatePlain(body, 240);

	const lines = [
		`${theme.fg("customMessageLabel", theme.bold("Context capsule"))}: ${theme.fg("accent", title)}`,
	];

	if (expanded) {
		if (details?.capsuleId) lines.push(theme.fg("dim", `id: ${details.capsuleId}`));
		lines.push("", body || theme.fg("dim", "No capsule body"));
	} else {
		lines.push(theme.fg("dim", preview || "No capsule body"));
		lines.push(theme.fg("dim", "Expand to view the full capsule."));
	}

	const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
	box.addChild(new Text(lines.join("\n"), 0, 0));
	return box;
}

function extractCapsuleMessageBody(content: unknown): string {
	const text = contentToText(content);
	const match = text.match(/<capsule\b[^>]*>\s*([\s\S]*?)\s*<\/capsule>/);
	return (match?.[1] ?? text).trim();
}

function extractCapsuleMessageTitle(content: unknown): string | undefined {
	const text = contentToText(content);
	const match = text.match(/<capsule\b[^>]*\btitle=("(?:\\.|[^"\\])*")/);
	if (!match?.[1]) return undefined;
	try {
		const parsed = JSON.parse(match[1]) as unknown;
		return typeof parsed === "string" && parsed.trim() ? parsed.trim() : undefined;
	} catch {
		return undefined;
	}
}

async function showCapsuleMenu(ctx: ExtensionCommandContext): Promise<void> {
	const options = [
		"New capsule from current context",
		"Launch capsule in new session",
		"List / preview capsules",
		"Edit capsule",
		"Delete capsule",
		"Status",
	];

	const choice = await ctx.ui.select("Context Capsules", options);
	if (!choice) return;

	switch (choice) {
		case "New capsule from current context":
			await createCapsule(ctx);
			return;
		case "Launch capsule in new session":
			await launchCapsule(ctx);
			return;
		case "List / preview capsules":
			await listCapsules(ctx);
			return;
		case "Edit capsule":
			await editCapsule(ctx);
			return;
		case "Delete capsule":
			await deleteCapsule(ctx);
			return;
		case "Status":
			await showStatus(ctx);
	}
}

async function createCapsule(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("/capsule new requires an interactive UI", "warning");
		return;
	}

	const sessionContext = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
	const items = groupMessages(sessionContext.messages).map(toContextItem);

	if (items.length === 0) {
		ctx.ui.notify("No conversation context available for a capsule yet", "info");
		return;
	}

	const selection = await ctx.ui.custom<CapsuleSelectionResult>((tui, theme, _keybindings, done) => {
		return new CapsuleSourceComponent(items, tui, theme, done);
	});

	if (!selection?.applied) {
		ctx.ui.notify("Capsule creation cancelled or unsupported outside the interactive TUI", "info");
		return;
	}

	if (selection.selectedItems.length === 0) {
		ctx.ui.notify("No context selected for capsule", "warning");
		return;
	}

	const draft = generateDraft(selection.selectedItems);
	const edited = await ctx.ui.editor("Edit capsule Markdown", draft);
	if (edited === undefined) {
		ctx.ui.notify("Capsule creation cancelled", "info");
		return;
	}

	const reviewed = await reviewSensitiveCapsuleBody(ctx, edited);
	if (reviewed === undefined) {
		ctx.ui.notify("Capsule creation cancelled", "info");
		return;
	}

	const suggestedTitle = inferTitle(reviewed) ?? inferTitle(draft) ?? "Untitled capsule";
	const titleInput = await ctx.ui.input("Capsule title:", suggestedTitle);
	const title = (titleInput?.trim() || suggestedTitle).trim();

	const store = await loadStore(ctx.cwd, ctx);
	const now = new Date().toISOString();
	const capsule: Capsule = {
		id: createCapsuleId(),
		title,
		body: reviewed.trimEnd() + "\n",
		createdAt: now,
		updatedAt: now,
		source: {
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile(),
			leafId: ctx.sessionManager.getLeafId(),
			selectedItemCount: selection.selectedItems.length,
		},
	};

	store.capsules.push(capsule);
	await saveStore(ctx.cwd, store);
	ctx.ui.notify(`Saved capsule: ${capsule.title}`, "info");
}

async function launchCapsule(ctx: ExtensionCommandContext): Promise<void> {
	const capsule = await selectCapsule(ctx, "Launch capsule in new session");
	if (!capsule) return;
	await launchSpecificCapsule(ctx, capsule);
}

async function listCapsules(ctx: ExtensionCommandContext): Promise<void> {
	const store = await loadStore(ctx.cwd, ctx);
	if (store.capsules.length === 0) {
		ctx.ui.notify("No capsules saved yet. Use /capsule new to create one.", "info");
		return;
	}

	const capsule = await selectCapsule(ctx, "Preview capsule", store);
	if (!capsule) return;

	const action = await ctx.ui.custom<PreviewAction>((tui, theme, _keybindings, done) => {
		return new CapsulePreviewComponent(capsule, tui, theme, done);
	});

	if (!action) {
		ctx.ui.notify("Capsule preview is unsupported outside the interactive TUI", "info");
		return;
	}

	switch (action) {
		case "launch":
			await launchSpecificCapsule(ctx, capsule);
			return;
		case "edit":
			await editSpecificCapsule(ctx, capsule);
			return;
		case "delete":
			await deleteSpecificCapsule(ctx, capsule);
			return;
		case "back":
			return;
	}
}

async function editCapsule(ctx: ExtensionCommandContext): Promise<void> {
	const capsule = await selectCapsule(ctx, "Edit capsule");
	if (!capsule) return;
	await editSpecificCapsule(ctx, capsule);
}

async function editSpecificCapsule(ctx: ExtensionCommandContext, capsule: Capsule): Promise<void> {
	const edited = await ctx.ui.editor(`Edit capsule: ${capsule.title}`, capsule.body);
	if (edited === undefined) {
		ctx.ui.notify("Capsule edit cancelled", "info");
		return;
	}

	const reviewed = await reviewSensitiveCapsuleBody(ctx, edited);
	if (reviewed === undefined) {
		ctx.ui.notify("Capsule edit cancelled", "info");
		return;
	}

	const inferred = inferTitle(reviewed) ?? capsule.title;
	const titleInput = await ctx.ui.input("Capsule title:", inferred);
	const title = (titleInput?.trim() || inferred).trim();

	const store = await loadStore(ctx.cwd, ctx);
	const index = store.capsules.findIndex((candidate) => candidate.id === capsule.id);
	if (index < 0) {
		ctx.ui.notify("Capsule no longer exists", "error");
		return;
	}

	store.capsules[index] = {
		...store.capsules[index]!,
		title,
		body: reviewed.trimEnd() + "\n",
		updatedAt: new Date().toISOString(),
	};
	await saveStore(ctx.cwd, store);
	ctx.ui.notify(`Updated capsule: ${title}`, "info");
}

async function deleteCapsule(ctx: ExtensionCommandContext): Promise<void> {
	const capsule = await selectCapsule(ctx, "Delete capsule");
	if (!capsule) return;
	await deleteSpecificCapsule(ctx, capsule);
}

async function deleteSpecificCapsule(ctx: ExtensionCommandContext, capsule: Capsule): Promise<void> {
	const confirmed = await ctx.ui.confirm("Delete capsule", `Delete capsule "${capsule.title}"?`);
	if (!confirmed) {
		ctx.ui.notify("Capsule deletion cancelled", "info");
		return;
	}

	const store = await loadStore(ctx.cwd, ctx);
	const before = store.capsules.length;
	store.capsules = store.capsules.filter((candidate) => candidate.id !== capsule.id);
	if (store.capsules.length === before) {
		ctx.ui.notify("Capsule no longer exists", "warning");
		return;
	}

	await saveStore(ctx.cwd, store);
	ctx.ui.notify(`Deleted capsule: ${capsule.title}`, "info");
}

async function launchSpecificCapsule(ctx: ExtensionCommandContext, capsule: Capsule): Promise<void> {
	const prompt = await promptForLaunch(ctx, capsule);
	if (!prompt) return;
	await launchCapsuleWithPrompt(ctx, capsule, prompt);
}

async function promptForLaunch(ctx: ExtensionCommandContext, capsule: Capsule): Promise<string | undefined> {
	const prompt = await ctx.ui.editor(
		`New prompt using "${capsule.title}"`,
		`Using the capsule context "${capsule.title}", `,
	);

	if (prompt === undefined) {
		ctx.ui.notify("Capsule launch cancelled", "info");
		return undefined;
	}

	const trimmed = prompt.trim();
	if (!trimmed) {
		ctx.ui.notify("Capsule launch cancelled: prompt cannot be empty", "warning");
		return undefined;
	}

	return trimmed;
}

async function launchCapsuleWithPrompt(
	ctx: ExtensionCommandContext,
	capsule: Capsule,
	prompt: string,
): Promise<void> {
	const parentSession = ctx.sessionManager.getSessionFile();
	const result = await ctx.newSession({
		parentSession,
		setup: async (sm) => {
			sm.appendSessionInfo(capsule.title);
			sm.appendCustomMessageEntry(CUSTOM_MESSAGE_TYPE, renderCapsuleForLlm(capsule), true, {
				capsuleId: capsule.id,
				capsuleTitle: capsule.title,
				sourceSession: capsule.source.sessionFile,
				sourceLeafId: capsule.source.leafId,
			});
		},
		withSession: async (newCtx) => {
			await newCtx.sendUserMessage(prompt);
		},
	});

	if (result.cancelled) ctx.ui.notify("Capsule launch cancelled", "info");
}

async function showStatus(ctx: ExtensionCommandContext): Promise<void> {
	const store = await loadStore(ctx.cwd, ctx);
	const latest = sortedCapsules(store.capsules)[0];
	const message = [
		`Capsules: ${store.capsules.length}`,
		`Store: ${getStorePath(ctx.cwd)}`,
		latest ? `Latest: ${latest.title}` : "Latest: none",
		`Current session: ${ctx.sessionManager.getSessionFile() ?? "in-memory"}`,
	].join("\n");
	ctx.ui.notify(message, "info");
}

async function selectCapsule(
	ctx: ExtensionCommandContext,
	title: string,
	store?: CapsuleStore,
): Promise<Capsule | undefined> {
	const loaded = store ?? (await loadStore(ctx.cwd, ctx));
	const capsules = sortedCapsules(loaded.capsules);
	if (capsules.length === 0) {
		ctx.ui.notify("No capsules saved yet. Use /capsule new to create one.", "info");
		return undefined;
	}

	const options = capsules.map((capsule, index) => {
		const updated = new Date(capsule.updatedAt).toLocaleString();
		return `${String(index + 1).padStart(2, "0")} ${capsule.title} — ${updated}`;
	});
	const choice = await ctx.ui.select(title, options);
	if (!choice) return undefined;

	const index = options.indexOf(choice);
	return index >= 0 ? capsules[index] : undefined;
}

async function loadStore(cwd: string, ctx?: ExtensionCommandContext): Promise<CapsuleStore> {
	const path = getStorePath(cwd);
	try {
		const raw = await readFile(path, "utf8");
		const parsed = JSON.parse(raw) as Partial<CapsuleStore>;
		if (parsed.version !== STORE_VERSION || !Array.isArray(parsed.capsules)) {
			const backupPath = await backupCorruptStore(path);
			ctx?.ui.notify(`Capsule store had an unsupported format and was moved to:\n${backupPath}`, "warning");
			return emptyStore();
		}
		return {
			version: STORE_VERSION,
			capsules: parsed.capsules.filter(isCapsule),
		};
	} catch (error: any) {
		if (error?.code === "ENOENT") return emptyStore();
		if (error instanceof SyntaxError) {
			const backupPath = await backupCorruptStore(path);
			ctx?.ui.notify(`Malformed capsule store was moved to:\n${backupPath}`, "warning");
			return emptyStore();
		}
		throw error;
	}
}

async function saveStore(cwd: string, store: CapsuleStore): Promise<void> {
	const path = getStorePath(cwd);
	const dir = dirname(path);
	await mkdir(dir, { recursive: true });

	const normalized: CapsuleStore = {
		version: STORE_VERSION,
		capsules: sortedCapsules(store.capsules),
	};
	const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(tmpPath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
	await rename(tmpPath, path);
}

function getStorePath(cwd: string): string {
	return resolve(cwd, STORE_RELATIVE_PATH);
}

function emptyStore(): CapsuleStore {
	return { version: STORE_VERSION, capsules: [] };
}

async function backupCorruptStore(path: string): Promise<string> {
	const backupPath = getCorruptStoreBackupPath(path);
	try {
		await rename(path, backupPath);
	} catch (error: any) {
		if (error?.code !== "ENOENT") throw error;
	}
	return backupPath;
}

function getCorruptStoreBackupPath(path: string): string {
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	return path.endsWith(".json")
		? path.replace(/\.json$/, `.corrupt.${timestamp}.json`)
		: `${path}.corrupt.${timestamp}.json`;
}

function sortedCapsules(capsules: Capsule[]): Capsule[] {
	return [...capsules].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function isCapsule(value: unknown): value is Capsule {
	const candidate = value as Capsule;
	return (
		!!candidate &&
		typeof candidate.id === "string" &&
		typeof candidate.title === "string" &&
		typeof candidate.body === "string" &&
		typeof candidate.createdAt === "string" &&
		typeof candidate.updatedAt === "string" &&
		!!candidate.source &&
		typeof candidate.source.cwd === "string" &&
		typeof candidate.source.selectedItemCount === "number"
	);
}

function createCapsuleId(): string {
	const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
	return `cap_${date}_${randomBytes(4).toString("hex")}`;
}

class CapsuleSourceComponent implements Component {
	private context: ContextItem[];
	private capsule: ContextItem[] = [];
	private activePane: Pane = "context";
	private selected = { context: 0, capsule: 0 };
	private scroll = { context: 0, capsule: 0 };
	private previewOpen = false;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(
		private readonly allItems: ContextItem[],
		private readonly tui: { terminal?: { rows?: number }; requestRender?: () => void },
		private readonly theme: any,
		private readonly done: (result: CapsuleSelectionResult) => void,
	) {
		this.context = [...allItems];
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
			this.done({ applied: false, selectedItems: [] });
			return;
		}

		if (matchesKey(data, Key.tab)) {
			this.activePane = this.activePane === "context" ? "capsule" : "context";
			this.previewOpen = false;
			this.invalidateAndRender();
			return;
		}

		if (matchesKey(data, Key.left)) {
			this.activePane = "context";
			this.previewOpen = false;
			this.invalidateAndRender();
			return;
		}

		if (matchesKey(data, Key.right)) {
			this.activePane = "capsule";
			this.previewOpen = false;
			this.invalidateAndRender();
			return;
		}

		if (matchesKey(data, Key.up)) {
			this.moveSelection(-1);
			return;
		}

		if (matchesKey(data, Key.down)) {
			this.moveSelection(1);
			return;
		}

		if (matchesKey(data, Key.space)) {
			this.moveCurrentItem();
			return;
		}

		if (matchesKey(data, Key.enter)) {
			this.previewOpen = !this.previewOpen;
			this.invalidateAndRender();
			return;
		}

		const key = data.toLowerCase();
		if (key === "a" || matchesKey(data, "a") || matchesKey(data, "shift+a")) {
			this.done({ applied: true, selectedItems: [...this.capsule].sort((a, b) => a.order - b.order) });
			return;
		}

		if (key === "r" || matchesKey(data, "r") || matchesKey(data, "shift+r")) {
			this.context = [...this.allItems];
			this.capsule = [];
			this.selected = { context: 0, capsule: 0 };
			this.scroll = { context: 0, capsule: 0 };
			this.activePane = "context";
			this.previewOpen = false;
			this.invalidateAndRender();
		}
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

		const safeWidth = Math.max(40, width);
		const gap = " ";
		const leftWidth = Math.floor((safeWidth - visibleWidth(gap)) / 2);
		const rightWidth = safeWidth - leftWidth - visibleWidth(gap);
		const listRows = this.getListRows();

		const lines: string[] = [];
		lines.push(fitAnsi(this.theme.fg("accent", this.theme.bold("New Context Capsule")), safeWidth));
		lines.push(
			fitAnsi(
				this.theme.fg("dim", "Move useful current context from the left into the capsule source on the right."),
				safeWidth,
			),
		);
		lines.push("");
		lines.push(
			this.renderPaneTop("Current context", leftWidth, this.activePane === "context") +
				gap +
				this.renderPaneTop("Capsule source", rightWidth, this.activePane === "capsule"),
		);

		const contextRows = this.renderPaneRows("context", leftWidth, listRows);
		const capsuleRows = this.renderPaneRows("capsule", rightWidth, listRows);
		for (let i = 0; i < listRows; i++) lines.push(contextRows[i]! + gap + capsuleRows[i]!);

		lines.push(this.renderPaneBottom(leftWidth) + gap + this.renderPaneBottom(rightWidth));
		lines.push(
			fitAnsi(
				this.theme.fg(
					"dim",
					"Tab/←/→ switch pane • ↑/↓ select • Space move • Enter preview • A continue • R reset • Esc cancel",
				),
				safeWidth,
			),
		);
		lines.push(
			fitAnsi(
				`${this.theme.fg("success", `${this.context.length}`)} context item${this.context.length === 1 ? "" : "s"} left • ${this.theme.fg("warning", `${this.capsule.length}`)} selected for capsule`,
				safeWidth,
			),
		);

		if (this.previewOpen) {
			lines.push("");
			lines.push(...this.renderPreview(safeWidth));
		}

		this.cachedWidth = width;
		this.cachedLines = lines.map((line) => fitAnsi(line, width));
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	private get activeItems(): ContextItem[] {
		return this.activePane === "context" ? this.context : this.capsule;
	}

	private getSelectedItem(): ContextItem | undefined {
		return this.activeItems[this.selected[this.activePane]];
	}

	private moveSelection(delta: number): void {
		const items = this.activeItems;
		if (items.length === 0) return;
		const next = clamp(this.selected[this.activePane] + delta, 0, items.length - 1);
		if (next === this.selected[this.activePane]) return;
		this.selected[this.activePane] = next;
		this.ensureVisible(this.activePane);
		this.invalidateAndRender();
	}

	private moveCurrentItem(): void {
		const fromPane = this.activePane;
		const from = fromPane === "context" ? this.context : this.capsule;
		const to = fromPane === "context" ? this.capsule : this.context;
		const index = this.selected[fromPane];
		const [item] = from.splice(index, 1);
		if (!item) return;

		to.push(item);
		to.sort((a, b) => a.order - b.order);

		this.selected[fromPane] = clamp(index, 0, Math.max(0, from.length - 1));
		const toPane: Pane = fromPane === "context" ? "capsule" : "context";
		this.selected[toPane] = Math.max(0, to.findIndex((candidate) => candidate.id === item.id));
		this.activePane = toPane;
		this.previewOpen = false;
		this.ensureVisible("context");
		this.ensureVisible("capsule");
		this.invalidateAndRender();
	}

	private ensureVisible(pane: Pane): void {
		const items = pane === "context" ? this.context : this.capsule;
		const rows = this.getListRows();
		const selected = this.selected[pane];

		if (items.length === 0) {
			this.scroll[pane] = 0;
			return;
		}

		if (selected < this.scroll[pane]) this.scroll[pane] = selected;
		if (selected >= this.scroll[pane] + rows) this.scroll[pane] = selected - rows + 1;
		this.scroll[pane] = clamp(this.scroll[pane], 0, Math.max(0, items.length - rows));
	}

	private getListRows(): number {
		const rows = this.tui.terminal?.rows ?? 30;
		return Math.max(6, Math.min(18, rows - 12));
	}

	private renderPaneTop(title: string, width: number, active: boolean): string {
		const styled = active ? this.theme.fg("accent", this.theme.bold(title)) : this.theme.fg("muted", title);
		return boxTop(styled, width);
	}

	private renderPaneBottom(width: number): string {
		return `└${"─".repeat(Math.max(0, width - 2))}┘`;
	}

	private renderPaneRows(pane: Pane, width: number, rows: number): string[] {
		const items = pane === "context" ? this.context : this.capsule;
		const selected = this.selected[pane];
		const start = this.scroll[pane];
		const visible = items.slice(start, start + rows);
		const result: string[] = [];

		if (items.length === 0) {
			const empty = pane === "context" ? "No context left" : "Move selected context here";
			result.push(boxContent(this.theme.fg("dim", empty), width));
		}

		for (let i = 0; i < visible.length; i++) {
			const item = visible[i]!;
			const absoluteIndex = start + i;
			const isSelected = this.activePane === pane && absoluteIndex === selected;
			const pointer = isSelected ? this.theme.fg("accent", "›") : " ";
			const number = String(item.order + 1).padStart(2, "0");
			const title = `${pointer} ${number} ${item.title}`;
			const subtitle = `    ${item.subtitle}`;
			result.push(boxContent(isSelected ? this.theme.fg("accent", title) : title, width));
			if (result.length < rows) result.push(boxContent(this.theme.fg("dim", subtitle), width));
		}

		if (items.length > rows) {
			const info = `${start + 1}-${Math.min(start + rows, items.length)} of ${items.length}`;
			if (result.length >= rows) result[rows - 1] = boxContent(this.theme.fg("dim", info), width);
		}

		while (result.length < rows) result.push(boxContent("", width));
		return result.slice(0, rows);
	}

	private renderPreview(width: number): string[] {
		const item = this.getSelectedItem();
		if (!item) return [fitAnsi(this.theme.fg("dim", "No item selected"), width)];

		const maxPreviewRows = Math.max(3, Math.min(10, (this.tui.terminal?.rows ?? 30) - this.getListRows() - 10));
		const header = `Preview ${String(item.order + 1).padStart(2, "0")} (${item.kind}, ~${item.estimatedTokens} tokens)`;
		const wrapped = wrapTextWithAnsi(item.preview, Math.max(20, width - 2));
		const lines = wrapped.slice(0, maxPreviewRows);
		if (wrapped.length > lines.length) lines.push(this.theme.fg("dim", `… ${wrapped.length - lines.length} more line(s)`));

		return [
			boxTop(this.theme.fg("accent", this.theme.bold(header)), width),
			...lines.map((line) => boxContent(line, width)),
			this.renderPaneBottom(width),
		];
	}

	private invalidateAndRender(): void {
		this.invalidate();
		this.tui.requestRender?.();
	}
}

class CapsulePreviewComponent implements Component {
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;
	private scroll = 0;

	constructor(
		private readonly capsule: Capsule,
		private readonly tui: { terminal?: { rows?: number }; requestRender?: () => void },
		private readonly theme: any,
		private readonly done: (action: PreviewAction) => void,
	) {}

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || data.toLowerCase() === "b") {
			this.done("back");
			return;
		}
		if (matchesKey(data, Key.down)) {
			this.scroll++;
			this.invalidateAndRender();
			return;
		}
		if (matchesKey(data, Key.up)) {
			this.scroll = Math.max(0, this.scroll - 1);
			this.invalidateAndRender();
			return;
		}
		const key = data.toLowerCase();
		if (key === "l") this.done("launch");
		if (key === "e") this.done("edit");
		if (key === "d") this.done("delete");
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

		const safeWidth = Math.max(40, width);
		const bodyWidth = Math.max(20, safeWidth - 2);
		const maxBodyRows = Math.max(6, (this.tui.terminal?.rows ?? 30) - 10);
		const wrapped = wrapTextWithAnsi(this.capsule.body, bodyWidth);
		this.scroll = clamp(this.scroll, 0, Math.max(0, wrapped.length - maxBodyRows));
		const visible = wrapped.slice(this.scroll, this.scroll + maxBodyRows);

		const lines = [
			fitAnsi(this.theme.fg("accent", this.theme.bold(`Capsule: ${this.capsule.title}`)), safeWidth),
			fitAnsi(
				this.theme.fg(
					"dim",
					`Updated ${new Date(this.capsule.updatedAt).toLocaleString()} • ${this.capsule.source.selectedItemCount} source item${this.capsule.source.selectedItemCount === 1 ? "" : "s"}`,
				),
				safeWidth,
			),
			boxTop(this.theme.fg("accent", "Preview"), safeWidth),
			...visible.map((line) => boxContent(line, safeWidth)),
			`└${"─".repeat(Math.max(0, safeWidth - 2))}┘`,
			fitAnsi(this.theme.fg("dim", "↑/↓ scroll • L launch • E edit • D delete • B/Esc back"), safeWidth),
		];

		this.cachedWidth = width;
		this.cachedLines = lines.map((line) => fitAnsi(line, width));
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	private invalidateAndRender(): void {
		this.invalidate();
		this.tui.requestRender?.();
	}
}

async function reviewSensitiveCapsuleBody(
	ctx: ExtensionCommandContext,
	markdown: string,
): Promise<string | undefined> {
	const { body: redacted, findings } = redactCapsuleBody(markdown);
	if (findings.length === 0) return markdown;

	if (!ctx.hasUI) {
		return redacted;
	}

	const summary = findings.map((finding) => `${finding.count} ${finding.label}`).join(", ");
	const choice = await ctx.ui.select(`Potential secrets found in capsule (${summary})`, [
		"Redact and continue",
		"Save as-is",
		"Cancel",
	]);

	switch (choice) {
		case "Redact and continue":
			return redacted;
		case "Save as-is":
			return markdown;
		default:
			return undefined;
	}
}

function redactCapsuleBody(markdown: string): { body: string; findings: SecretFinding[] } {
	const patterns: Array<{
		label: string;
		pattern: RegExp;
		replacement: string | ((...args: any[]) => string);
	}> = [
		{
			label: "private key block(s)",
			pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
			replacement: `-----BEGIN PRIVATE KEY-----\n${REDACTION_PLACEHOLDER}\n-----END PRIVATE KEY-----`,
		},
		{
			label: ".env-style secret assignment(s)",
			pattern: /^(\s*[A-Z][A-Z0-9_]*(?:API|TOKEN|SECRET|KEY|PASSWORD|PASS)[A-Z0-9_]*\s*=\s*)(["']?)[^\n"']{8,}\2\s*$/gim,
			replacement: (_match, prefix: string, quote: string) => `${prefix}${quote}${REDACTION_PLACEHOLDER}${quote}`,
		},
		{
			label: "inline credential assignment(s)",
			pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\b(\s*[:=]\s*)(["']?)[A-Za-z0-9_\-./+=]{12,}\3/gi,
			replacement: (_match, key: string, separator: string, quote: string) =>
				`${key}${separator}${quote}${REDACTION_PLACEHOLDER}${quote}`,
		},
		{
			label: "GitHub token(s)",
			pattern: /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/g,
			replacement: REDACTION_PLACEHOLDER,
		},
		{
			label: "Anthropic token(s)",
			pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
			replacement: REDACTION_PLACEHOLDER,
		},
		{
			label: "OpenAI token(s)",
			pattern: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}\b/g,
			replacement: REDACTION_PLACEHOLDER,
		},
		{
			label: "AWS access key id(s)",
			pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
			replacement: REDACTION_PLACEHOLDER,
		},
		{
			label: "Slack token(s)",
			pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
			replacement: REDACTION_PLACEHOLDER,
		},
	];

	let body = markdown;
	const findings: SecretFinding[] = [];
	for (const { label, pattern, replacement } of patterns) {
		const result = replaceAndCount(body, pattern, replacement);
		body = result.body;
		if (result.count > 0) findings.push({ label, count: result.count });
	}

	return { body, findings };
}

function replaceAndCount(
	input: string,
	pattern: RegExp,
	replacement: string | ((...args: any[]) => string),
): { body: string; count: number } {
	let count = 0;
	const body = input.replace(pattern, (...args: any[]) => {
		count++;
		return typeof replacement === "function" ? replacement(...args) : replacement;
	});
	return { body, count };
}

function generateDraft(items: ContextItem[]): string {
	const firstTitle = items[0]?.title.replace(/^turn:\s*/, "").replace(/^context:\s*/, "") ?? "Untitled capsule";
	const source = items
		.map((item) => {
			return [`### ${String(item.order + 1).padStart(2, "0")} ${item.title}`, "", item.preview].join("\n");
		})
		.join("\n\n---\n\n");

	return `# ${firstTitle}\n\n## Purpose\nDescribe what this capsule should preserve for the next clean conversation.\n\n## Distilled context\nEdit this section down to only what should be carried forward. Remove the back-and-forth that is no longer useful.\n\n---\n\n## Selected source material\n\n${source}\n`;
}

function renderCapsuleForLlm(capsule: Capsule): string {
	return `The following context capsule was selected by the user to seed this clean conversation. Use it as prior context, but do not assume any unmentioned details from the source conversation.\n\n<capsule title=${JSON.stringify(capsule.title)} id=${JSON.stringify(capsule.id)}>\n\n${capsule.body.trim()}\n\n</capsule>`;
}

function inferTitle(markdown: string): string | undefined {
	const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
	if (heading) return truncatePlain(heading, 100);
	const firstLine = markdown
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	return firstLine ? truncatePlain(firstLine.replace(/^#+\s*/, ""), 100) : undefined;
}

function groupMessages(messages: AgentMessage[]): ContextGroup[] {
	const groups: Array<Omit<ContextGroup, "id" | "order">> = [];
	let current: Omit<ContextGroup, "id" | "order"> | undefined;

	for (const message of messages) {
		if ((message as any).role === "user") {
			current = { kind: "turn", messages: [] };
			groups.push(current);
		} else if (!current) {
			current = { kind: "context", messages: [] };
			groups.push(current);
		}
		current.messages.push(message);
	}

	const seen = new Map<string, number>();
	return groups.map((group, order) => {
		const baseId = hashGroup(group.messages);
		const occurrence = seen.get(baseId) ?? 0;
		seen.set(baseId, occurrence + 1);
		return {
			id: `${baseId}:${occurrence}`,
			order,
			kind: group.kind,
			messages: group.messages,
		};
	});
}

function toContextItem(group: ContextGroup): ContextItem {
	const title = makeTitle(group);
	const toolNames = collectToolNames(group.messages);
	const messageSummary = summarizeRoles(group.messages);
	const charCount = group.messages.reduce((total, message) => total + serializeMessage(message).length, 0);
	const estimatedTokens = Math.max(1, Math.ceil(charCount / 4));
	const subtitleParts = [messageSummary, `~${estimatedTokens} tokens`];
	if (toolNames.length > 0) subtitleParts.push(`tools: ${toolNames.slice(0, 4).join(", ")}${toolNames.length > 4 ? "…" : ""}`);

	return {
		...group,
		title,
		subtitle: subtitleParts.join(" • "),
		preview: group.messages.map(serializeMessage).join("\n\n"),
		estimatedTokens,
	};
}

function makeTitle(group: ContextGroup): string {
	const firstUser = group.messages.find((message) => (message as any).role === "user");
	const first = firstUser ?? group.messages[0];
	if (!first) return group.kind === "turn" ? "empty turn" : "empty context";

	const prefix = group.kind === "turn" ? "turn" : "context";
	const text = messageBrief(first);
	return `${prefix}: ${text || roleLabel((first as any).role)}`;
}

function summarizeRoles(messages: AgentMessage[]): string {
	const counts = new Map<string, number>();
	for (const message of messages) {
		const role = roleLabel((message as any).role);
		counts.set(role, (counts.get(role) ?? 0) + 1);
	}
	return [...counts.entries()].map(([role, count]) => `${count} ${role}`).join(", ");
}

function collectToolNames(messages: AgentMessage[]): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const message of messages) {
		const anyMessage = message as any;
		if (anyMessage.role === "toolResult" && typeof anyMessage.toolName === "string") {
			if (!seen.has(anyMessage.toolName)) {
				seen.add(anyMessage.toolName);
				names.push(anyMessage.toolName);
			}
		}
		if (anyMessage.role === "bashExecution" && !seen.has("bash")) {
			seen.add("bash");
			names.push("bash");
		}
		if (Array.isArray(anyMessage.content)) {
			for (const block of anyMessage.content) {
				if (block?.type === "toolCall" && typeof block.name === "string" && !seen.has(block.name)) {
					seen.add(block.name);
					names.push(block.name);
				}
			}
		}
	}
	return names;
}

function messageBrief(message: AgentMessage): string {
	const anyMessage = message as any;
	if (anyMessage.role === "bashExecution") return `! ${truncatePlain(anyMessage.command ?? "", 80)}`;
	if (anyMessage.role === "branchSummary") return truncatePlain(anyMessage.summary ?? "branch summary", 80);
	if (anyMessage.role === "compactionSummary") return truncatePlain(anyMessage.summary ?? "compaction summary", 80);
	if (anyMessage.role === "custom") return truncatePlain(contentToText(anyMessage.content), 80);
	if (anyMessage.role === "toolResult") return `${anyMessage.toolName ?? "tool"} result`;
	return truncatePlain(contentToText(anyMessage.content), 80);
}

function serializeMessage(message: AgentMessage): string {
	const anyMessage = message as any;
	const role = roleLabel(anyMessage.role);

	if (anyMessage.role === "bashExecution") {
		const output = truncatePlain(anyMessage.output ?? "", 1_500);
		return `[bash] ${anyMessage.command ?? ""}\nexit: ${anyMessage.exitCode ?? "unknown"}${anyMessage.truncated ? " (truncated)" : ""}\n${output}`.trim();
	}

	if (anyMessage.role === "toolResult") {
		return `[tool result: ${anyMessage.toolName ?? "unknown"}]\n${truncatePlain(contentToText(anyMessage.content), 1_500)}`;
	}

	if (anyMessage.role === "branchSummary") {
		return `[branch summary]\n${truncatePlain(anyMessage.summary ?? "", 2_000)}`;
	}

	if (anyMessage.role === "compactionSummary") {
		return `[compaction summary]\n${truncatePlain(anyMessage.summary ?? "", 2_000)}`;
	}

	if (anyMessage.role === "custom") {
		return `[custom: ${anyMessage.customType ?? "unknown"}]\n${truncatePlain(contentToText(anyMessage.content), 2_000)}`;
	}

	return `[${role}]\n${truncatePlain(contentToText(anyMessage.content), 2_000)}`;
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);

	return content
		.map((block) => {
			if (!block || typeof block !== "object") return String(block);
			const anyBlock = block as any;
			if (anyBlock.type === "text") return anyBlock.text ?? "";
			if (anyBlock.type === "thinking") return `[thinking] ${anyBlock.thinking ?? ""}`;
			if (anyBlock.type === "image") return "[image]";
			if (anyBlock.type === "toolCall") return `[tool call: ${anyBlock.name ?? "unknown"} ${safeJson(anyBlock.arguments)}]`;
			return safeJson(anyBlock);
		})
		.filter(Boolean)
		.join("\n");
}

function normalizeMessage(message: AgentMessage): unknown {
	const anyMessage = message as any;
	return {
		role: anyMessage.role,
		content: normalizeContent(anyMessage.content),
		toolCallId: anyMessage.toolCallId,
		toolName: anyMessage.toolName,
		isError: anyMessage.isError,
		command: anyMessage.command,
		output: anyMessage.output,
		exitCode: anyMessage.exitCode,
		cancelled: anyMessage.cancelled,
		truncated: anyMessage.truncated,
		customType: anyMessage.customType,
		summary: anyMessage.summary,
	};
}

function normalizeContent(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block) => {
		if (!block || typeof block !== "object") return block;
		const anyBlock = block as any;
		if (anyBlock.type === "toolCall") {
			return {
				type: anyBlock.type,
				name: anyBlock.name,
				arguments: anyBlock.arguments,
			};
		}
		return anyBlock;
	});
}

function hashGroup(messages: AgentMessage[]): string {
	return createHash("sha1")
		.update(JSON.stringify(messages.map(normalizeMessage)))
		.digest("hex")
		.slice(0, 16);
}

function roleLabel(role: string | undefined): string {
	switch (role) {
		case "toolResult":
			return "tool";
		case "bashExecution":
			return "bash";
		case "branchSummary":
			return "branch summary";
		case "compactionSummary":
			return "compaction";
		default:
			return role ?? "message";
	}
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value ?? {});
	} catch {
		return "[unserializable]";
	}
}

function truncatePlain(text: string, maxLength: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function boxTop(title: string, width: number): string {
	const innerWidth = Math.max(0, width - 2);
	const label = ` ${title} `;
	const labelWidth = visibleWidth(label);
	if (labelWidth >= innerWidth) return `┌${fitAnsi(label, innerWidth)}┐`;
	return `┌${label}${"─".repeat(innerWidth - labelWidth)}┐`;
}

function boxContent(content: string, width: number): string {
	return `│${fitAnsi(content, Math.max(0, width - 2))}│`;
}

function fitAnsi(text: string, width: number): string {
	const truncated = truncateToWidth(text, Math.max(0, width), "…");
	const padding = Math.max(0, width - visibleWidth(truncated));
	return truncated + " ".repeat(padding);
}
