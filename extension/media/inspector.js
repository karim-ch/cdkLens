// The inspector panel: one construct (or one line of code), where it comes from,
// what can be edited, what an edit would change, and what is live in AWS.
//
// The extension posts plain data ("view", "live", "result", ...) and this script
// re-renders the whole panel from `state` on every message. Edits and actions
// are sent back with vscode.postMessage.
(() => {
	const { vscode, html, tile, prettyJson, plural, basename, timeAgo } = window.cdklens;
	const app = document.getElementById("app");

	const state = {
		/** The construct or call site being shown. */
		view: undefined,
		/** Outcome of the last preview, apply, or save. */
		result: undefined,
		/** { text, started } while a synth is running. */
		busy: undefined,
		error: undefined,
		/** The extension's synth state, for the empty screen. */
		appState: undefined,
		resourceFilter: "",
		/** What is deployed, when connected to AWS. */
		live: undefined,
		/** Log group name -> events, or "loading". */
		logs: {},
	};
	let busyTicker;

	// ---------- Page ----------

	function render() {
		document.body.classList.toggle("is-busy", Boolean(state.busy));
		const view = state.view;

		if (!view) {
			app.innerHTML = html`${busyBar()}${impact(state.result)}${!state.result && emptyState()}`;
			return;
		}
		if (view.missing) {
			app.innerHTML = html`${busyBar()}
				<div class="empty fade-in">
					${tile(undefined, "l")}
					<h2>Not in the current synth</h2>
					<p class="mono">${view.path}</p>
					<p>It may have been renamed or removed. Pick it again from the cdkLens explorer.</p>
				</div>`;
			return;
		}

		app.innerHTML = html`
			${busyBar()}
			${state.error && errorBanner(state.error)}
			${view.stale && staleBanner()}
			${hero(view)}
			${impact(state.result)}
			${sourceLayers(view)}
			${view.mode === "site" && instances(view)}
			${view.mode === "construct" && liveSection(state.live)}
			${view.mode === "construct" && generatedResources(view)}
		`;
	}

	function emptyState() {
		const appState = state.appState;
		if (appState === "synthesizing" || appState === "idle" || appState === undefined) {
			return html`
				<div class="fade-in" style="padding-top: 8px">
					<div class="row" style="gap: 16px">
						<div class="skeleton" style="width: 48px; height: 48px; border-radius: 12px"></div>
						<div class="grow">
							<div class="skeleton" style="width: 30%; height: 11px"></div>
							<div class="skeleton" style="width: 55%; height: 22px; margin-top: 8px"></div>
						</div>
					</div>
					<div class="stats">
						${[1, 2, 3].map(() => html`<div class="stat"><div class="skeleton" style="height: 36px"></div></div>`)}
					</div>
					<div class="skeleton" style="height: 180px; margin-top: 32px; border-radius: 14px"></div>
					<p class="muted" style="text-align: center; margin-top: 24px">Synthesizing your CDK app…</p>
				</div>`;
		}
		if (appState === "failed") {
			return html`
				<div class="empty fade-in">
					${tile("cdk", "l")}
					<h2>Synth failed</h2>
					<p>cdkLens runs your app's own synth. The cdkLens output channel has the error.</p>
					<button class="primary" data-act="refresh">Try again</button>
				</div>`;
		}
		if (appState === "no-app") {
			return html`
				<div class="empty fade-in">
					${tile("cdk", "l")}
					<h2>No CDK app found</h2>
					<p>Open a folder that contains a <code>cdk.json</code>, or set <code>cdkLens.appPath</code>.</p>
				</div>`;
		}
		return html`
			<div class="empty fade-in">
				${tile("cdk", "l")}
				<h2>Pick a construct</h2>
				<p>Select anything in the cdkLens explorer, or click a lens above a <code>new …(this, "Id")</code> line.</p>
			</div>`;
	}

	function busyBar() {
		if (!state.busy) return "";
		return html`
			<div class="busy">
				<span class="spinner"></span>
				<span>${state.busy.text}…</span>
				<span class="elapsed" id="elapsed">${elapsedSeconds()}</span>
				<span class="busy-progress"></span>
			</div>`;
	}

	function elapsedSeconds() {
		return state.busy ? `${Math.round((Date.now() - state.busy.started) / 1000)}s` : "";
	}

	function errorBanner(message) {
		return html`
			<div class="banner bad fade-in">
				<span>⚠</span><span>${message}</span><span class="spacer"></span>
				<button class="ghost" data-act="dismiss-error">Dismiss</button>
			</div>`;
	}

	function staleBanner() {
		return html`
			<div class="banner warn">
				<span>Source changed since the last synth. Values below may be out of date.</span>
				<span class="spacer"></span>
				<button data-act="refresh">Resynthesize</button>
			</div>`;
	}

	// ---------- Header ----------

	const KIND_LABELS = {
		stack: "Stack",
		"nested-stack": "Nested stack",
		stage: "Stage",
		resource: "CloudFormation resource",
		construct: "Construct",
		app: "App",
	};

	function hero(view) {
		const kind = view.mode === "site" ? "Call site" : (KIND_LABELS[view.kind] ?? "Construct");
		const [innermost] = view.layers;
		const reach = innermost?.reach;
		const details = [view.fqn, view.type].filter(Boolean);

		return html`
			<header class="hero fade-in">
				${tile(view.service, "l")}
				<div style="min-width: 0">
					<div class="eyebrow">${kind}</div>
					<h1>${view.id}</h1>
					<div class="sub">${details.map((d, i) => html`${i > 0 && html`<span class="faint">·</span>`}<span class="mono">${d}</span>`)}</div>
				</div>
				<div class="hero-actions">
					${innermost && html`<button class="ghost" title="Open the line that creates this" ${openAttrs(innermost)}>Go to source</button>`}
					${view.mode === "construct" && html`<button class="ghost" data-act="reveal" data-path="${view.path}" title="Show in the cdkLens explorer">Reveal</button>`}
				</div>
			</header>
			${view.mode === "construct" ? breadcrumbs(view.path) : html`<div class="crumbs"><span class="seg current">${view.path}</span></div>`}
			<div class="stats">
				${stat("Resources", view.resourceCount.toLocaleString(), `of ${view.totals.resources.toLocaleString()} in the app`)}
				${
					view.mode === "construct"
						? stat("Stack", view.stack ?? "—", "", { small: true })
						: stat("Instances", (view.instances?.length ?? 0) + (view.moreInstances ?? 0), "constructs created here")
				}
				${
					reach
						? stat(
								"Edits here reach",
								plural(reach.stacks, "stack"),
								reach.stacks > 1 ? "shared code" : "this stack only",
							)
						: stat("Source", "—", "no user frame")
				}
			</div>`;
	}

	function stat(label, value, hint, { small = false } = {}) {
		return html`
			<div class="stat">
				<div class="label">${label}</div>
				<div class="value ${small && "small"}" title="${value}">${value}</div>
				${hint && html`<div class="hint">${hint}</div>`}
			</div>`;
	}

	function breadcrumbs(path) {
		const parts = path.split("/").filter(Boolean);
		const segments = parts.map((part, i) => {
			const isLast = i === parts.length - 1;
			const target = `/${parts.slice(0, i + 1).join("/")}`;
			const segment = isLast
				? html`<span class="seg current">${part}</span>`
				: html`<span class="seg" data-act="inspect" data-path="${target}">${part}</span>`;
			return html`${i > 0 && html`<span class="faint">/</span>`}${segment}`;
		});
		return html`<div class="crumbs">${segments}</div>`;
	}

	/** data-* attributes for a link that opens a file at a line. */
	function openAttrs({ file, line, column = 1 }) {
		return html`data-act="open" data-file="${file}" data-line="${line}" data-col="${column}"`;
	}

	// ---------- Where it comes from ----------

	function sourceLayers(view) {
		if (view.layers.length === 0) {
			return section(
				"Source",
				"",
				html`<div class="card"><div class="no-props">This construct was created entirely inside a library; none of its trace is your code.</div></div>`,
			);
		}
		const subtitle =
			view.layers.length > 1 ? "Innermost first. Each layer is a place you can change this construct." : "";
		const resolving =
			view.resolving && html`<span class="pill info"><span class="spinner s"></span>Resolving types</span>`;
		const layers = view.layers.map((layer, i) => layerCard(layer, i, view.totals.stacks));
		return section("Where it comes from", subtitle, html`<div class="layers">${layers}</div>`, resolving);
	}

	function layerCard(layer, index, totalStacks) {
		const { reach } = layer;
		const shared = reach.stacks > 1;
		const share = Math.max(4, Math.round((reach.stacks / Math.max(1, totalStacks)) * 100));
		const editable = layer.props.filter((prop) => prop.editable);
		const computed = layer.props.filter((prop) => !prop.editable);
		const hiddenStacks = reach.stacks - reach.stackNames.length;
		const stackList = reach.stackNames.join("\n") + (hiddenStacks > 0 ? `\n+${hiddenStacks} more` : "");

		return html`
			<div class="layer ${index === 0 && "first"} fade-in">
				<div class="card">
					<div class="layer-head">
						<span class="layer-label">${index === 0 ? "Defined here" : "Called from"}</span>
						<span class="callee" title="${layer.snippet}">${callee(layer)}</span>
						<span class="spacer"></span>
						<a class="loc" title="${layer.file}" ${openAttrs(layer)}>${basename(layer.rel)}:${layer.line}</a>
					</div>
					<div class="reach ${shared && "shared"}" title="${stackList}">
						<span class="meter" title="${share}% of the app's stacks"><i style="width: ${share}%"></i></span>
						<span>Edits here reach <b>${plural(reach.resources, "resource")}</b> in <b>${plural(reach.stacks, "stack")}</b></span>
						${shared && html`<span class="pill warn"><span class="dot"></span>Shared code</span>`}
					</div>
					${
						layer.note
							? html`<div class="no-props">${layer.note}.</div>`
							: editable.length > 0
								? html`<div class="props">${editable.map((prop) => editableRow(layer.index, prop))}</div>`
								: html`<div class="no-props">No literal values at this call. ${computed.length > 0 && "Its props are computed in code."}</div>`
					}
					${
						computed.length > 0 &&
						html`
							<details class="computed">
								<summary>
									<span class="chev">›</span>${plural(computed.length, "computed value")}
									<span class="faint">· not editable here</span>
								</summary>
								${computed.map(readonlyRow)}
							</details>`
					}
				</div>
			</div>`;
	}

	function callee(layer) {
		if (layer.kind === "unknown") return html`<span class="faint">${layer.snippet || "code"}</span>`;
		const id = layer.constructId ? html`(<span class="str">"${layer.constructId}"</span>)` : "(…)";
		return html`${layer.kind === "new" && html`<span class="kw">new</span> `}${layer.callee}${id}`;
	}

	/** "partitionKey.name" with the parent part dimmed. */
	function propKey(key) {
		const dot = key.lastIndexOf(".");
		if (dot < 0) return key;
		return html`<span class="parent">${key.slice(0, dot + 1)}</span>${key.slice(dot + 1)}`;
	}

	function editableRow(layerIndex, prop) {
		const id = `prop-${layerIndex}-${prop.index}`;
		const data = html`id="${id}" data-layer="${layerIndex}" data-prop="${prop.index}" data-orig="${prop.value}"`;

		let control;
		if (prop.type === "boolean") {
			control = html`
				<label class="switch"><input type="checkbox" ${data} ${prop.value === "true" && "checked"} /><span class="track"></span></label>
				<span class="mono muted" data-mirror="${id}">${prop.value}</span>`;
		} else if (prop.type === "enum") {
			// "RemovalPolicy.DESTROY": the select shows "DESTROY", the owner sits next to it.
			const owner = prop.value.slice(0, prop.value.lastIndexOf("."));
			const options = (prop.options ?? []).map(
				(option) =>
					html`<option value="${option}" ${option === prop.value && "selected"}>${option.slice(option.lastIndexOf(".") + 1)}</option>`,
			);
			control = html`<select ${data}>${options}</select><span class="unit">${owner}</span>`;
		} else {
			const unit = prop.type?.startsWith("duration:") && prop.type.split(":")[1];
			const inputType = prop.type === "number" || unit ? "number" : "text";
			control = html`<input type="${inputType}" value="${prop.value}" spellcheck="false" ${data} />${unit && html`<span class="unit">${unit}</span>`}`;
		}

		const origin =
			prop.definedAt &&
			html`
				<div class="origin">
					from <span class="mono">${prop.text}</span> · defined in
					<a class="link" ${openAttrs(prop.definedAt)}>${basename(prop.definedAt.rel)}:${prop.definedAt.line}</a>
				</div>`;

		return html`
			<div class="prop" data-row="${id}">
				<span class="key" title="${prop.key}">${propKey(prop.key)}</span>
				<div class="control">${control}${origin}</div>
				<div class="prop-actions">
					<button class="ghost" data-act="reset" data-target="${id}">Reset</button>
					<button data-act="preview" data-target="${id}" title="Resynthesize and diff, then put the file back">Preview</button>
					<button class="primary" data-act="apply" data-target="${id}" title="Write the change and resynthesize">Apply</button>
				</div>
			</div>`;
	}

	function readonlyRow(prop) {
		return html`
			<div class="prop">
				<span class="key" title="${prop.key}">${propKey(prop.key)}</span>
				<span class="readonly" title="${prop.text}">${prop.text}</span>
				<span class="why" title="${prop.reason ?? ""}">${prop.reason}</span>
			</div>`;
	}

	// ---------- What a change does ----------

	function impact(result) {
		if (!result) return "";
		if (result.kind === "save") return saveImpact(result);

		const outcome = !result.ok ? "failed" : result.preview ? "preview" : "applied";
		const badge = {
			failed: html`<span class="pill bad"><span class="dot"></span>Synth failed</span>`,
			preview: html`<span class="pill info"><span class="dot"></span>Preview · not applied</span>`,
			applied: result.undone
				? html`<span class="pill"><span class="dot"></span>Undone</span>`
				: result.stale
					? html`<span class="pill"><span class="dot"></span>No longer in the file</span>`
					: html`<span class="pill ok"><span class="dot"></span>Applied</span>`,
		}[outcome];

		let actions = html`<button class="ghost" data-act="dismiss-result">Close</button>`;
		if (outcome === "preview") {
			actions = html`
				<button class="ghost" data-act="dismiss-result">Discard</button>
				<button class="primary" data-act="apply-preview">Apply this change</button>`;
		} else if (outcome === "applied" && result.canUndo && !result.undone && !result.stale) {
			actions = html`${actions}<button data-act="undo">Undo</button>`;
		}

		const header = html`
			<div class="impact-head">
				${badge}
				<div class="impact-title">
					<span class="change">${result.key}: <span class="from">${result.from}</span> → <span class="to">${result.to}</span></span>
					<div class="impact-meta">
						${result.rel} · resynthesized in ${(result.durationMs / 1000).toFixed(1)}s${result.reverted && " · file restored"}${result.stale && " · the file has changed since, so this result is history and Undo is off"}
					</div>
				</div>
				<span class="spacer"></span>
				${actions}
			</div>`;

		const notRestored =
			result.notRestored &&
			html`
				<div class="banner bad">
					<span>⚠</span>
					<span>cdkLens could not put <span class="mono">${result.rel}</span> back. It may still hold <span class="mono">${result.to}</span>: check it.</span>
				</div>`;

		if (!result.ok) {
			return html`
				<div class="impact failed fade-in">
					${header}
					${notRestored}
					<div class="impact-foot">
						<div class="muted">${result.reverted && "Your file was restored. "}Synth output:</div>
						<div class="output">${result.output}</div>
					</div>
				</div>`;
		}

		const sourceChange =
			result.sourceDiff?.length > 0 &&
			html`
				<div class="impact-foot">
					<div class="row">
						<span class="section-title">Source change</span>
						<span class="spacer"></span>
						<a class="loc" ${openAttrs({ file: result.file, line: firstChangedLine(result.sourceDiff) })}>${result.rel}</a>
					</div>
					${codeDiff(result.sourceDiff)}
				</div>`;

		return html`
			<div class="impact ${outcome} fade-in">
				${header}
				${notRestored}
				${impactTotals(result.diff.totals)}
				${
					result.diff.groups.length === 0
						? html`<div class="no-change">No CloudFormation resource changes. ${result.note ?? "This edit has no effect on anything deployed."}</div>`
						: changeList(result.diff.groups)
				}
				${sourceChange}
			</div>`;
	}

	function saveImpact(result) {
		const { totals, groups } = result.diff;
		const deletes = groups.some((group) => group.action === "delete");
		const risky = totals.replacements > 0 || deletes;
		const files = (result.files ?? []).map((file, i) => html`${i > 0 && ", "}<span class="mono">${file}</span>`);

		return html`
			<div class="impact ${risky ? "failed" : "preview"} fade-in">
				<div class="impact-head">
					${
						risky
							? html`<span class="pill bad"><span class="dot"></span>Risky save</span>`
							: html`<span class="pill info"><span class="dot"></span>Last save</span>`
					}
					<div class="impact-title">
						What your last save changes
						<div class="impact-meta">${files.length ? files : "saved files"} · compared with the previous synth, nothing deployed</div>
					</div>
					<span class="spacer"></span>
					<button class="ghost" data-act="dismiss-result">Dismiss</button>
				</div>
				${impactTotals(totals)}
				${changeList(groups)}
			</div>`;
	}

	function impactTotals({ stacks, resources, replacements }) {
		return html`
			<div class="impact-stats">
				<div><div class="num">${stacks}</div><div class="lbl">${stacks === 1 ? "stack changes" : "stacks change"}</div></div>
				<div><div class="num">${resources}</div><div class="lbl">${resources === 1 ? "resource changes" : "resources change"}</div></div>
				<div>
					<div class="num ${replacements > 0 ? "bad" : "ok"}">${replacements}</div>
					<div class="lbl">${replacements > 0 ? "replacements: data or downtime risk" : "replacements"}</div>
				</div>
			</div>`;
	}

	const MAX_OPEN_CHANGES = 30;
	const MAX_OPEN_STACKS = 8;

	/** One row per change, however many stacks it is in. A long list starts with its first rows. */
	function changeList(groups) {
		const rest = groups.slice(MAX_OPEN_CHANGES);
		return html`<div class="changes">
			${groups.slice(0, MAX_OPEN_CHANGES).map(changeRow)}
			${rest.length > 0 && html`<details><summary><span class="chev">›</span> ${plural(rest.length, "more change")}</summary>${rest.map(changeRow)}</details>`}
		</div>`;
	}

	function changeRow(change) {
		const { action, stacks, source } = change;
		const chips = html`<div class="change-stacks">${stacks.map(stackChip)}</div>`;
		return html`
			<div class="change-row">
				${tile(change.service, "s")}
				<span class="tag ${action}">${action}</span>
				<div class="grow">
					<div class="mono ellipsis" title="${change.constructPath}">${change.where}</div>
					<div class="faint tiny">${change.resourceType}${change.properties.length > 0 && html` · <span class="mono">${change.properties.join(", ")}</span>`}</div>
				</div>
				<div class="change-actions">
				${source && html`<button class="ghost loc" title="Open the line that creates this" ${openAttrs(source)}>${source.rel}</button>`}
				${change.constructPath && html`<button class="ghost" data-act="inspect" data-path="${change.constructPath}" title="Show this construct here">Inspect</button>`}
				</div>
				${stacks.length > MAX_OPEN_STACKS ? html`<details class="change-stacks-all"><summary><span class="chev">›</span> in ${stacks.length} stacks</summary>${chips}</details>` : chips}
			</div>`;
	}

	/** Opens the stack in the dashboard. One that this change adds or removes has no page there. */
	function stackChip({ path, name, status }) {
		if (status !== "changed") return html`<span class="pill">${name} · stack ${status}</span>`;
		return html`<button class="pill" data-act="stack" data-path="${path}" title="Open ${name} in the dashboard">${name}</button>`;
	}

	/** What a deploy would change, in one collapsible list per stack. */
	function stackList(stacks, className = "") {
		const openFirst = stacks.length <= 6;
		return html`<div class="stack-list ${className}">${stacks.map((stack, i) => stackDetails(stack, openFirst && i < 3))}</div>`;
	}

	function stackDetails(stack, open) {
		const replacements = stack.resources.filter((r) => r.replacement).length;
		return html`
			<details ${open && "open"}>
				<summary>
					<span class="chev">›</span>
					<span class="stack-name">${stack.name}</span>
					<span class="spacer"></span>
					${stack.status !== "changed" && html`<span class="tag ${stack.status === "added" ? "create" : "delete"}">${stack.status}</span>`}
					<span class="pill">${plural(stack.resources.length, "resource")}</span>
					${replacements > 0 && html`<span class="pill bad">${replacements} replace</span>`}
				</summary>
				${stack.resources.map(resourceChangeRow)}
			</details>`;
	}

	function resourceChangeRow(change) {
		const action = change.replacement ? "replace" : change.action.toLowerCase();
		const label = action[0].toUpperCase() + action.slice(1);
		const link =
			change.constructPath && html`data-act="inspect" data-path="${change.constructPath}" style="cursor: pointer"`;
		return html`
			<div class="res-row" title="${change.constructPath ?? change.logicalId}" ${link}>
				${tile(change.service, "s")}
				<span class="tag ${action}">${label}</span>
				<span class="lid">${change.logicalId}</span>
				<span class="rtype">${change.resourceType}</span>
				${change.properties.length > 0 && html`<div class="changed">${change.properties.join(", ")}</div>`}
			</div>`;
	}

	function firstChangedLine(lines) {
		return lines.find((line) => line.kind !== " ")?.n ?? 1;
	}

	function codeDiff(lines) {
		const rows = lines.map((line) => {
			const className = line.kind === "+" ? "add" : line.kind === "-" ? "del" : "";
			return html`<div class="ln ${className}"><span class="n">${line.n}</span><span class="m">${line.kind.trim()}</span><span>${line.text}</span></div>`;
		});
		return html`<div class="code">${rows}</div>`;
	}

	// ---------- Live in AWS (read-only) ----------

	const LIVE_STATUS = {
		deployed: ["ok", "Deployed"],
		failed: ["bad", "Failed"],
		"in-progress": ["info", "In progress"],
		"not-deployed": ["", "Not deployed"],
		"other-account": ["warn", "Other account"],
		unreadable: ["warn", "Can't read"],
	};

	function liveSection(live) {
		if (!live) return "";
		const title = "Live in AWS";
		const refresh = html`<button class="ghost" data-act="live-refresh" title="Reload from AWS">Refresh</button>`;

		if (!live.connected) {
			const credentials = live.profile
				? html`the <code>${live.profile}</code> profile`
				: "your default AWS credentials";
			return section(
				title,
				"read-only",
				html`
					<div class="card">
						<div class="card-body row">
							<div class="grow">
								<b>See what is deployed for this construct</b>
								<div class="muted small" style="margin-top: 2px">
									Deploy status, what a deploy would change, the last failure mapped to source, console links and
									logs. Uses ${credentials} with read-only calls. Doesn't deploy.
								</div>
							</div>
							<button class="primary" data-act="connect-aws">Connect to AWS</button>
						</div>
					</div>`,
			);
		}
		if (live.loading) {
			return section(
				title,
				"read-only",
				html`<div class="card"><div class="card-body"><div class="skeleton" style="height: 56px"></div></div></div>`,
				html`<span class="pill info"><span class="spinner s"></span>Loading</span>`,
			);
		}
		if (live.error && !live.status) {
			return section(title, "read-only", html`<div class="banner bad">${live.error}</div>`, refresh);
		}

		const [tone, label] = LIVE_STATUS[live.status] ?? ["", live.status ?? "Unknown"];
		const facts = [
			live.stackName && html`<span class="mono">${live.stackName}</span>`,
			live.region,
			live.lastUpdated && `updated ${timeAgo(live.lastUpdated)}`,
		].filter(Boolean);
		const statusRow = html`
			<div class="card-body row" style="flex-wrap: wrap">
				<span class="pill ${tone}" title="${live.rawStatus ?? ""}"><span class="dot"></span>${label}</span>
				<span class="muted small">${facts.map((fact, i) => html`${i > 0 && html`<span class="faint"> · </span>`}${fact}`)}</span>
				<span class="spacer"></span>
				${live.stackUrl && html`<button class="ghost" data-act="open-url" data-url="${live.stackUrl}">Open stack in console</button>`}
			</div>`;

		if (live.status === "not-deployed" || live.status === "other-account" || live.status === "unreadable") {
			const why = live.error ?? "This stack hasn't been deployed with these credentials.";
			return section(
				title,
				"read-only",
				html`<div class="card">${statusRow}<div class="no-props">${why}</div></div>`,
				refresh,
			);
		}

		return section(
			title,
			"read-only",
			html`
				<div class="card">
					${statusRow}
					${live.warnings?.length > 0 && html`<div class="no-props">Couldn't read: ${live.warnings.join("; ")}</div>`}
					${lastFailure(live)}
					${deployedVsLocal(live)}
					${deployedResources(live)}
					${logs(live)}
				</div>`,
			refresh,
		);
	}

	function lastFailure(live) {
		if (!live.failures?.length) return "";
		const failures = live.failures.map(
			(failure) => html`
				<div class="live-fail ${failure.inConstruct && "mine"}">
					<div class="row">
						<span class="tag delete">${failure.status.replace(/_/g, " ").toLowerCase()}</span>
						<span class="mono">${failure.logicalId}</span>
						<span class="faint tiny">${failure.type}</span>
						<span class="spacer"></span>
						${failure.source && html`<a class="loc" ${openAttrs(failure.source)}>${failure.source.rel}</a>`}
					</div>
					<div class="reason">${failure.reason}</div>
				</div>`,
		);
		return html`<div class="live-block"><div class="live-label bad">Last deploy failed</div>${failures}</div>`;
	}

	function deployedVsLocal(live) {
		const pending = live.pending;
		if (!pending) return "";
		if (pending.totals.resources === 0) {
			return html`
				<div class="live-block">
					<div class="live-label ok">In sync</div>
					<div class="muted small">The deployed stack matches your code. A deploy would change nothing.</div>
				</div>`;
		}
		const scope =
			pending.underConstruct > 0
				? `${pending.underConstruct} of them in this construct.`
				: "None of them are in this construct.";
		return html`
			<div class="live-block">
				<div class="live-label warn">Your code differs from what is deployed</div>
				<div class="muted small" style="margin-bottom: 6px">
					A deploy now would change ${plural(pending.totals.resources, "resource")} in this stack.
					${pending.totals.replacements > 0 && html`<span class="pill bad">${pending.totals.replacements} replace</span>`}
					${scope}
				</div>
				${stackList(pending.stacks, "nested")}
			</div>`;
	}

	function deployedResources(live) {
		if (!live.resources?.length) return "";
		const total = live.resources.length + (live.moreResources ?? 0);
		const rows = live.resources.map((resource) => {
			const status = resource.status && !resource.status.endsWith("_COMPLETE") && ` · ${resource.status}`;
			return html`
				<div class="live-res">
					${tile(resource.service, "s")}
					<div class="grow">
						<div class="mono small ellipsis" title="${resource.physicalId ?? ""}">${resource.physicalId ?? "(no physical id)"}</div>
						<div class="faint tiny">${resource.logicalId} · ${resource.type}${status}</div>
					</div>
					${resource.url && html`<button class="ghost" data-act="open-url" data-url="${resource.url}" title="Open in the AWS console">Console</button>`}
				</div>`;
		});
		return html`
			<details class="live-block" ${live.resources.length <= 6 && "open"}>
				<summary class="live-label"><span class="chev">›</span> Deployed resources <span class="faint">(${total})</span></summary>
				${rows}
				${live.moreResources > 0 && html`<div class="more">+${live.moreResources} more</div>`}
			</details>`;
	}

	function logs(live) {
		if (!live.logGroups?.length) return "";
		const groups = live.logGroups.map((group) => {
			const events = state.logs[group];
			let body = "";
			if (events === "loading") body = html`<div class="skeleton" style="height: 40px; margin-top: 6px"></div>`;
			else if (events?.length === 0)
				body = html`<div class="faint small" style="margin-top: 6px">No events in the last hour.</div>`;
			else if (events) {
				// .logs keeps whitespace (log lines are preformatted), so no line breaks around the rows.
				const rows = events.map(
					(event) =>
						html`<div><span class="faint">${new Date(event.time).toLocaleTimeString()}</span> ${event.message}</div>`,
				);
				body = html`<div class="logs">${rows}</div>`;
			}
			const logAttrs = html`data-group="${group}" data-region="${live.region}" data-account="${live.account ?? ""}"`;
			return html`
				<div class="log-group">
					<div class="row">
						<span class="mono small grow ellipsis">${group}</span>
						<button class="ghost" data-act="recent-logs" ${logAttrs}>Recent</button>
						<button data-act="tail-logs" ${logAttrs}>Tail</button>
					</div>
					${body}
				</div>`;
		});
		return html`<div class="live-block"><div class="live-label">Logs</div>${groups}</div>`;
	}

	// ---------- Lists ----------

	function instances(view) {
		if (!view.instances?.length) return "";
		const total = view.instances.length + (view.moreInstances ?? 0);
		const rows = view.instances.map(
			(instance) => html`
				<div class="list-row" data-act="inspect" data-path="${instance.path}">
					<div class="main">
						<div class="title">${instance.path.split("/").pop()}</div>
						<div class="meta">${instance.path}</div>
					</div>
					<span class="pill">${instance.stack}</span>
				</div>`,
		);
		return section(
			"Instances",
			`${plural(total, "construct")} created by this line`,
			html`<div class="list">${rows}${view.moreInstances > 0 && html`<div class="more">+${view.moreInstances} more</div>`}</div>`,
		);
	}

	function generatedResources(view) {
		if (!view.resources?.length) return "";
		const filter = state.resourceFilter.toLowerCase();
		const shown = view.resources.filter(
			(r) => !filter || `${r.logicalId} ${r.type} ${r.rel}`.toLowerCase().includes(filter),
		);
		const rows = shown.map(
			(resource) => html`
				<details class="res">
					<summary>
						<span class="chev">›</span>
						${tile(resource.service, "s")}
						<div class="grow">
							<div class="title mono ellipsis">${resource.logicalId}</div>
							<div class="meta faint tiny">${resource.rel}</div>
						</div>
						<span class="faint tiny">${resource.type}</span>
					</summary>
					<pre class="json">${prettyJson(resource.props ?? {})}</pre>
				</details>`,
		);
		const search =
			view.resources.length > 6 &&
			html`<div class="toolbar"><input type="search" id="resource-filter" placeholder="Filter resources" value="${state.resourceFilter}" /></div>`;
		return section(
			"Generated CloudFormation",
			"What CDK actually synthesized",
			html`
				${search}
				<div class="list">
					${rows.length ? rows : html`<div class="more">No match</div>`}
					${view.moreResources > 0 && html`<div class="more">+${view.moreResources} more not shown</div>`}
				</div>`,
		);
	}

	function section(title, subtitle, body, aside) {
		return html`
			<section class="section">
				<div class="section-head">
					<span class="section-title">${title}</span>
					<span class="section-sub">${subtitle}</span>
					${aside && html`<span class="spacer"></span>${aside}`}
				</div>
				${body}
			</section>`;
	}

	// ---------- Editing ----------

	function currentValue(field) {
		return field.type === "checkbox" ? String(field.checked) : field.value;
	}

	function resetField(field) {
		if (field.type === "checkbox") field.checked = field.dataset.orig === "true";
		else field.value = field.dataset.orig;
		markDirty(field);
	}

	/** Shows Preview/Apply on a row once its value differs from the source. */
	function markDirty(field) {
		const dirty = currentValue(field) !== field.dataset.orig;
		app.querySelector(`[data-row="${field.id}"]`)?.classList.toggle("is-dirty", dirty);
		field.classList.toggle("dirty", dirty);
		field.closest(".switch")?.classList.toggle("dirty", dirty);
		const mirror = app.querySelector(`[data-mirror="${field.id}"]`);
		if (mirror) mirror.textContent = currentValue(field);
	}

	function sendEdit(field, preview) {
		state.error = undefined;
		vscode.postMessage({
			type: "edit",
			layer: Number(field.dataset.layer),
			prop: Number(field.dataset.prop),
			value: currentValue(field),
			preview,
		});
	}

	function startBusy(text) {
		state.busy = { text, started: Date.now() };
		clearInterval(busyTicker);
		busyTicker = setInterval(() => {
			const counter = document.getElementById("elapsed");
			if (counter) counter.textContent = elapsedSeconds();
		}, 500);
		render();
	}

	function stopBusy() {
		state.busy = undefined;
		clearInterval(busyTicker);
	}

	app.addEventListener("input", (event) => {
		const field = event.target;
		if (field.id === "resource-filter") {
			// Re-rendering replaces the input, so put the cursor back where it was.
			state.resourceFilter = field.value;
			const cursor = field.selectionStart;
			render();
			const again = document.getElementById("resource-filter");
			again?.focus();
			again?.setSelectionRange(cursor, cursor);
			return;
		}
		if (field.dataset.layer !== undefined) markDirty(field);
	});

	app.addEventListener("change", (event) => {
		if (event.target.dataset.layer !== undefined) markDirty(event.target);
	});

	// Enter previews, Ctrl/Cmd+Enter applies, Escape resets.
	app.addEventListener("keydown", (event) => {
		const field = event.target;
		if (field.dataset?.layer === undefined) return;
		if (event.key === "Enter" && currentValue(field) !== field.dataset.orig) {
			sendEdit(field, !(event.ctrlKey || event.metaKey));
		}
		if (event.key === "Escape") resetField(field);
	});

	const actions = {
		open: (el) =>
			vscode.postMessage({
				type: "open",
				file: el.dataset.file,
				line: Number(el.dataset.line),
				column: Number(el.dataset.col),
			}),
		inspect: (el) => vscode.postMessage({ type: "inspect", path: el.dataset.path }),
		stack: (el) => vscode.postMessage({ type: "stack", path: el.dataset.path }),
		reveal: (el) => vscode.postMessage({ type: "reveal", path: el.dataset.path }),
		refresh: () => vscode.postMessage({ type: "refresh" }),
		"dismiss-error": () => {
			state.error = undefined;
			render();
		},
		"dismiss-result": () => {
			state.result = undefined;
			render();
		},
		reset: (el) => resetField(document.getElementById(el.dataset.target)),
		preview: (el) => sendEdit(document.getElementById(el.dataset.target), true),
		apply: (el) => sendEdit(document.getElementById(el.dataset.target), false),
		"apply-preview": () => {
			const { layer, prop, raw } = state.result;
			vscode.postMessage({ type: "edit", layer, prop, value: raw, preview: false });
		},
		undo: () => vscode.postMessage({ type: "undo" }),
		"connect-aws": () => vscode.postMessage({ type: "connectAws" }),
		"live-refresh": () => vscode.postMessage({ type: "liveRefresh" }),
		"open-url": (el) => vscode.postMessage({ type: "openUrl", url: el.dataset.url }),
		"recent-logs": (el) => {
			state.logs[el.dataset.group] = "loading";
			render();
			vscode.postMessage({
				type: "recentLogs",
				group: el.dataset.group,
				region: el.dataset.region,
				account: el.dataset.account,
			});
		},
		"tail-logs": (el) =>
			vscode.postMessage({
				type: "tailLogs",
				group: el.dataset.group,
				region: el.dataset.region,
				account: el.dataset.account,
			}),
	};

	app.addEventListener("click", (event) => {
		const el = event.target.closest("[data-act]");
		if (!el || state.busy) return;
		event.preventDefault();
		actions[el.dataset.act]?.(el);
	});

	// ---------- Messages from the extension ----------

	window.addEventListener("message", ({ data: message }) => {
		switch (message.type) {
			case "view":
				state.view = message.view;
				if (!state.busy) state.error = undefined;
				break;
			case "empty":
				state.view = undefined;
				state.appState = message.state;
				break;
			case "state":
				state.appState = message.state;
				if (state.view) state.view.stale = message.state === "stale";
				// A resynth started elsewhere (a save, the refresh button): show progress here too.
				if (message.state === "synthesizing" && state.view && !state.busy) return startBusy("Resynthesizing");
				if (message.state !== "synthesizing" && state.busy?.text === "Resynthesizing") stopBusy();
				break;
			case "busy":
				return startBusy(message.text);
			case "result":
				stopBusy();
				state.result = message.result;
				render();
				document.querySelector(".impact")?.scrollIntoView({ behavior: "smooth", block: "start" });
				return;
			case "result-stale":
				if (state.result && state.result.kind !== "save" && !state.result.preview) state.result.stale = true;
				break;
			case "undone":
				stopBusy();
				if (state.result) state.result.undone = true;
				break;
			case "live":
				state.live = message.live;
				break;
			case "logs":
				state.logs[message.group] = message.events;
				break;
			case "error":
				stopBusy();
				state.error = message.message;
				break;
		}
		render();
	});

	render();
	vscode.postMessage({ type: "ready" });
})();
