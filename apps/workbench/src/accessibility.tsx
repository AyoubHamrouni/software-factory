/**
 * Usability and accessibility helpers for the Plan 10 workbench (10.6).
 *
 * SCOPE: presentation only. Nothing here changes service semantics, the
 * server security posture, or what data is shown — only how rendered output
 * stays reachable and bounded:
 *
 * - Statuses are text already (no color styling anywhere in the workbench);
 *   `BoundedList` keeps long outputs from growing the DOM without bound and
 *   says so in text (an `<output>` element, carrying the implicit `status`
 *   role), never by color alone.
 * - `LOG_LINES_RENDER_CAP` mirrors the adapter's 20-line log excerpt bound
 *   (`live-adapter.ts`) at render time, so even hand-supplied excerpts
 *   cannot render unbounded `<pre>` blocks.
 * - `SkipLink` + `MAIN_CONTENT_ID` give keyboard users a first-tab bypass
 *   to the primary content landmark.
 *
 * LAYOUT (documented; no CSS-in-JS in this workspace): views render
 * unstyled semantic HTML — landmarks, headings, lists — that follows the
 * viewport width by normal block flow. There are no fixed widths, no media
 * queries, and no tables. Log `<pre>` blocks preserve long lines; hosts
 * own overflow chrome, and each excerpt is a keyboard-focusable scroll
 * region (a named `<section>` carrying the implicit `region` role,
 * `tabIndex={0}`) so it stays operable when the host makes it scroll.
 * See `README.md` ("Layout and responsiveness").
 */

export const MAIN_CONTENT_ID = "workbench-main-content";

/**
 * Maximum log lines rendered for one excerpt. Mirrors LOG_EXCERPT_LINES in
 * `live-adapter.ts` so render-time and adapter-time bounds agree.
 */
export const LOG_LINES_RENDER_CAP = 20;

/** Maximum rows rendered for any repeated list before an overflow note. */
export const LONG_LIST_CAP = 100;

/**
 * First-tab bypass to the primary content landmark. The target carries
 * `tabIndex={-1}` so the jump lands keyboard focus, not just the scroll.
 */
export function SkipLink(): React.JSX.Element {
	return <a href={`#${MAIN_CONTENT_ID}`}>Skip to main content</a>;
}

export function BoundedList<T>({
	items,
	itemKey,
	renderItem,
	listLabel,
}: {
	items: readonly T[];
	itemKey: (item: T, index: number) => string;
	renderItem: (item: T, index: number) => React.ReactNode;
	listLabel: string;
}): React.JSX.Element {
	const visible = items.slice(0, LONG_LIST_CAP);
	const hidden = items.length - visible.length;
	return (
		<>
			<ul aria-label={listLabel}>
				{visible.map((item, index) => (
					<li key={itemKey(item, index)}>{renderItem(item, index)}</li>
				))}
			</ul>
			{hidden > 0 ? (
				<output>
					{`Showing first ${visible.length} of ${items.length} ${listLabel.toLowerCase()} — refine filters to narrow the list; nothing further is rendered.`}
				</output>
			) : null}
		</>
	);
}

/**
 * Render at most LOG_LINES_RENDER_CAP lines of a log excerpt plus a text
 * overflow note. The adapter already bounds excerpts to 20 lines; this
 * keeps the render bound even for hand-supplied excerpts.
 */
export function boundedLogLines(excerpt: { totalLines: number; lines: string[] }): {
	rendered: string[];
	hidden: number;
} {
	const rendered = excerpt.lines.slice(0, LOG_LINES_RENDER_CAP);
	const widest = Math.max(excerpt.totalLines, excerpt.lines.length);
	return { rendered, hidden: Math.max(0, widest - rendered.length) };
}
