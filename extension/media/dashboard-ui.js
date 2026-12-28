// Building blocks of the dashboard pages: icons, status badges, buttons that
// go somewhere, and small formatting helpers. No state in here.
(() => {
	const { html, raw, tile, basename } = window.cdklens;

	const ICON = {
		check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
		sync: '<path d="M20 11a8 8 0 0 0-14.9-3.9M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3.9M20 20v-4h-4"/>',
		ghost: '<circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/>',
		question: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/>',
		drift:
			'<path d="M6 3v12"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
		heart: '<path d="M19.5 12.6 12 20l-7.5-7.4a4.9 4.9 0 0 1 7.5-6.3 4.9 4.9 0 0 1 7.5 6.3z"/>',
		broken:
			'<path d="M19.5 12.6 12 20l-7.5-7.4a4.9 4.9 0 0 1 7.5-6.3 4.9 4.9 0 0 1 7.5 6.3z"/><path d="m12 6.3-2 4 4 2-2 4"/>',
		progress: '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
		apps: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
		arrows: '<path d="M7 7h10M7 7l3-3M7 7l3 3"/><path d="M17 17H7m10 0-3-3m3 3-3 3"/>',
		events: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
		refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
		copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
		external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
		code: '<path d="m8 8-5 4 5 4M16 8l5 4-5 4"/>',
		cloud: '<path d="M7 18a5 5 0 0 1-.9-9.9A6 6 0 0 1 17.6 9 4.5 4.5 0 0 1 17 18z"/>',
		alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>',
		inspect: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6M11 8v6"/>',
	};
	const icon = (name) =>
		raw(
			`<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`,
		);

	// ---- Status: always a color, an icon and a word ----

	const SYNC = {
		Synced: ["good", "check", "Synced"],
		OutOfSync: ["warning", "sync", "Out of sync"],
		Missing: ["serious", "ghost", "Not deployed"],
		Unknown: ["unknown", "question", "Unknown"],
	};
	const HEALTH = {
		Healthy: ["good", "heart", "Healthy"],
		Progressing: ["info", "progress", "Progressing"],
		Degraded: ["critical", "broken", "Degraded"],
		Missing: ["serious", "ghost", "Missing"],
		Unknown: ["unknown", "question", "Unknown"],
	};

	const DRIFT = {
		Drifted: ["warning", "drift", "Drifted"],
		InSync: ["good", "check", "No drift"],
		NotChecked: ["unknown", "question", "Not checked"],
		Unknown: ["unknown", "question", "Unknown"],
	};

	function badge(tone, iconName, label, { title = "", spin = false } = {}) {
		return html`<span class="badge ${tone} ${spin && "spin"}" title="${title}">${icon(iconName)}${label}</span>`;
	}
	function syncBadge(sync) {
		const [tone, name, label] = SYNC[sync] ?? SYNC.Unknown;
		return badge(tone, name, label, { title: `Sync: ${label}` });
	}
	function healthBadge(health) {
		const [tone, name, label] = HEALTH[health] ?? HEALTH.Unknown;
		return badge(tone, name, label, { title: `Health: ${label}`, spin: name === "progress" });
	}
	function driftBadge(status) {
		const [tone, name, label] = DRIFT[status] ?? DRIFT.Unknown;
		return badge(tone, name, label, { title: `Drift: ${label}` });
	}
	const checkingBadge = () => badge("info", "progress", "Checking", { spin: true });

	/** CloudFormation's own status, such as UPDATE_COMPLETE, in lower case with a tone. */
	function cfnBadge(status = "", spin = true) {
		const [tone, name] = /FAILED/.test(status)
			? ["critical", "broken"]
			: /ROLLBACK/.test(status)
				? ["serious", "alert"]
				: /IN_PROGRESS/.test(status)
					? ["info", "progress"]
					: /DELETE_COMPLETE/.test(status)
						? ["unknown", "ghost"]
						: ["good", "check"];
		return badge(tone, name, status.replaceAll("_", " ").toLowerCase(), { spin: spin && name === "progress" });
	}

	/** The tone that sums up a stack: its health, or a warning when healthy but out of sync or drifted. */
	function toneOf(status) {
		if (!status) return "none";
		const [tone] = HEALTH[status.health] ?? HEALTH.Unknown;
		const differs = status.sync === "OutOfSync" || status.drift?.status === "Drifted";
		return tone === "good" && differs ? "warning" : tone;
	}

	function callout(tone, body) {
		return html`<div class="callout ${tone}">${body}</div>`;
	}

	// ---- Buttons that go somewhere ----

	/** Opens a stack's page in the dashboard. */
	function stackLink(stackPath, label, className = "link") {
		return html`<button class="${className}" data-act="stack" data-path="${stackPath}">${label}</button>`;
	}

	/** The line that created a construct, and the inspector for it: a table's Code column. */
	function codeCell({ source, constructPath }) {
		if (!source) return html`<span class="dim" title="Created entirely inside a library">—</span>`;
		return html`<div class="code-cell">
			<button class="link src" data-act="openSource" data-path="${constructPath}" title="Open ${source.file}:${source.line}">${basename(source.file)}:${source.line}</button>
			<button class="icon-btn" data-act="inspect" data-path="${constructPath}" title="Inspect: where it comes from, its values, and what an edit would change" aria-label="Inspect">${icon("inspect")}</button>
		</div>`;
	}

	/** Tile, name and type: a table's Resource column. */
	function resourceCell({ service, constructPath, logicalId }, stackPath, below) {
		return html`<div class="cell-main">${tile(service, "s")}<div class="grow">
			<span class="trunc" title="${constructPath ?? logicalId}">${shortPath(constructPath, stackPath) || logicalId}</span>${below}</div></div>`;
	}

	/** A command to copy, or why there is none. cdkLens never runs it. */
	function command({ text, note }, label) {
		return html`${
			text &&
			html`<div class="cmd">${label && html`<span class="dim">${label}</span>`}<code>${text}</code>
			<button class="icon-btn" data-act="copy" data-text="${text}" title="Copy" aria-label="Copy the command">${icon("copy")}</button></div>`
		}
			${note && html`<div class="dim">${note}</div>`}`;
	}

	/** A table body that starts with its first rows, and a button for the rest. */
	function rows(state, table, items, limit, row) {
		const shown = state.expanded.has(table) ? items : items.slice(0, limit);
		return html`<tbody>${shown.map(row)}</tbody>${
			shown.length < items.length &&
			html`<tfoot><tr><td colspan="9"><button class="link" data-act="showAll" data-table="${table}">Show ${items.length - shown.length} more</button></td></tr></tfoot>`
		}`;
	}

	/** A construct path inside its stack, "/Dev/Orders/Api/Handler" -> "Api/Handler". */
	function shortPath(constructPath, stackPath) {
		if (!constructPath) return "";
		return constructPath.startsWith(`${stackPath}/`) ? constructPath.slice(stackPath.length + 1) : constructPath;
	}

	window.cdklens.dashboard = {
		icon,
		badge,
		syncBadge,
		healthBadge,
		driftBadge,
		checkingBadge,
		cfnBadge,
		toneOf,
		callout,
		stackLink,
		codeCell,
		resourceCell,
		command,
		rows,
		shortPath,
	};
})();
