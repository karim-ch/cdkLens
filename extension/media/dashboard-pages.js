// The dashboard's pages, as markup built from the page's state: applications,
// out of sync, deploy events, and one stack. Nothing here talks to the extension.
(() => {
	const { html, tile, plural, serviceName, timeAgo } = window.cdklens;
	const ui = window.cdklens.dashboard;
	const { icon, callout } = ui;

	/** Rows a long table starts with. */
	const LONG_TABLE = 100;
	const EVENT_HOURS = [1, 6, 24, 72, 168];

	const stacksOf = (info) => info.map.groups.flatMap((group) => group.stacks);
	const isChecking = (aws) => Boolean(aws.connecting || aws.checking);

	// ---- Header ----

	function header(state) {
		const { info, route } = state;
		if (!info) return "";
		const outOfSync = info.statuses.filter((s) => s.sync === "OutOfSync").length;
		const tab = (page, iconName, label, count, warn) => {
			const on = route.page === page || (page === "apps" && route.page === "stack");
			return html`<button class="tab ${on && "on"}" data-act="go" data-page="${page}" ${on && html`aria-current="page"`}>${icon(iconName)}${label}${count > 0 && html`<span class="count ${warn && "warn"}">${count}</span>`}</button>`;
		};
		return html`
			<div class="topbar">
				<span class="app-name">${info.app ?? "cdkLens"}</span>
				${environmentTabs(info)}
				<span class="spacer"></span>
				${awsChip(info)}${synthChip(info.synth)}
				<button class="ghost" data-act="checkAws" ${(isChecking(info.aws) || !info.map) && "disabled"} title="Ask AWS about every stack again. Read-only.">${icon("cloud")}${checkLabel(info.aws)}</button>
				<button class="ghost" data-act="resynthesize" ${info.synth.state === "synthesizing" && "disabled"} title="Synthesize the app again from the code on disk">${icon("refresh")}Resynthesize</button>
			</div>
			<nav class="tabs" aria-label="Dashboard pages">
				${tab("apps", "apps", "Applications", info.map?.totals.stacks)}
				${tab("out-of-sync", "arrows", "Out of sync", outOfSync, true)}
				${tab("events", "events", "Deploy events")}
				<span class="foot">Read-only. cdkLens doesn't deploy; it shows the command that would.</span>
			</nav>`;
	}

	function checkLabel(aws) {
		if (aws.connecting) return "Connecting";
		return aws.checking ? `Checking ${aws.checking.done}/${aws.checking.total}` : "Check AWS";
	}

	function environmentTabs(info) {
		if (info.environments.length < 2) {
			return html`<button class="link env-hint" data-act="chooseEnvironment" title="Switch between dev, staging and prod, each with its own AWS profile">Several environments? Set them up</button>`;
		}
		return html`<div class="envs" role="group" aria-label="Environment" title="${info.environmentsNote}">${info.environments.map(
			({ name, profile, region }) => {
				const on = name === info.environment;
				return html`<button class="${on && "on"}" data-act="environment" data-name="${name}" aria-pressed="${on}" title="${[name, profile, region].filter(Boolean).join(" · ")}">${name}</button>`;
			},
		)}</div>`;
	}

	function awsChip({ aws }) {
		if (aws.error) return html`<span class="chip bad" title="${aws.error}">${icon("cloud")}AWS unreachable</span>`;
		if (!aws.identity) return "";
		return html`<span class="chip" title="${aws.identity.arn}">${icon("cloud")}${aws.profile ?? "default"} · ${aws.identity.account}</span>`;
	}

	function synthChip(synth) {
		if (synth.state === "synthesizing") return html`<span class="chip spin">${icon("progress")}Synthesizing</span>`;
		if (synth.state === "failed") return html`<span class="chip bad">${icon("alert")}Synth failed</span>`;
		if (synth.state === "stale") {
			return html`<span class="chip warn" title="The source changed since the last synth">${icon("alert")}Stale</span>`;
		}
		if (!synth.at) return "";
		return html`<span class="chip last-synth" title="${synth.mode === "cli" ? "CDK CLI synth" : "Direct synth"}">${icon("code")}Synth ${(synth.durationMs / 1000).toFixed(1)}s · ${timeAgo(synth.at)}</span>`;
	}

	// ---- Shared parts ----

	/** The current page, under whatever is wrong with the synth. */
	function page(state) {
		const { info, route } = state;
		if (!info) return html`<div class="skeleton block"></div>`;
		const notice = state.notice && callout("critical", state.notice);
		if (!info.map) return html`${notice}${noApp(info)}`;
		const pages = { stack: stackPage, "out-of-sync": outOfSyncPage, events: eventsPage, apps: appsPage };
		return html`${notice}
			${info.synth.state === "failed" && synthFailure(info.synth)}
			${info.untraced && callout("warning", info.untraced)}
			${pages[route.page](state)}`;
	}

	/** There is no synth to show: why, and what to do about it. */
	function noApp({ synth, environment }) {
		const empty = (iconName, title, body, action) =>
			html`<div class="empty">${icon(iconName)}<h2>${title}</h2><p>${body}</p>${action}</div>`;
		const chooseApp = html`<button class="primary" data-act="chooseApp">Choose CDK App</button>`;
		switch (synth.state) {
			case "failed":
				return synthFailure(synth);
			case "no-app":
				return empty(
					"alert",
					"No CDK app found",
					"Open a folder that contains a cdk.json, or point cdkLens at one.",
					chooseApp,
				);
			case "pick-app":
				return empty("apps", "Several CDK apps here", "Choose the one cdkLens should look at.", chooseApp);
			case "synthesizing":
				return html`<div class="empty spin">${icon("progress")}<h2>Synthesizing ${environment}…</h2><p>Running the app with asset bundling off. Large apps take a few seconds.</p></div>`;
			default:
				return empty(
					"code",
					"Not synthesized yet",
					"cdkLens runs the app the way cdk synth does, and reads the result.",
					html`<button class="primary" data-act="resynthesize">Synthesize</button>`,
				);
		}
	}

	function synthFailure(synth) {
		return callout(
			"critical",
			html`<div class="row"><b>The app failed to synthesize.</b><span class="grow">Fix the error and try again.</span>
				<button class="primary" data-act="resynthesize">Resynthesize</button></div>
				<pre class="synth-error" tabindex="0" data-scroll="synth-error">${synth.error?.trim()}</pre>`,
		);
	}

	/** How to connect, or why AWS can't be read. Nothing once connected. */
	function awsPanel({ info }) {
		const { aws } = info;
		if (aws.error) {
			return callout(
				"critical",
				html`<b>Can't read AWS${info.environment && ` for ${info.environment}`}.</b> ${aws.error}
					${ui.command(aws.login)}
					<div class="dim">Sign in, then press Check AWS. Everything about the code works without AWS.</div>`,
			);
		}
		if (aws.connected) return "";
		const credentials = aws.profile ? html`the <code>${aws.profile}</code> profile` : "your default AWS credentials";
		return html`<div class="callout connect">
			<div class="grow"><b>See what is live in AWS</b>
				<div class="dim">Sync and health of every stack, deploy events, metrics and logs. Uses ${credentials}, with read-only calls.</div></div>
			<button class="primary" data-act="checkAws" ${aws.connecting && "disabled"}>${aws.connecting ? "Connecting…" : "Connect to AWS"}</button></div>`;
	}

	/** A part that loads on its own: its value (an old one while loading), its error, or a placeholder. */
	function part(slot, show) {
		if (slot?.value) return show(slot.value);
		if (slot?.error) return callout("critical", slot.error);
		return html`<div class="skeleton block"></div>`;
	}

	// ---- Applications ----

	function appsPage(state) {
		const { info, filter } = state;
		const { totals } = info.map;
		const statuses = new Map(info.statuses.map((s) => [s.stackPath, s]));
		const text = filter.text.toLowerCase();
		const matches = (stack) => {
			const status = statuses.get(stack.path);
			if (filter.sync && status?.sync !== filter.sync) return false;
			if (filter.health && status?.health !== filter.health) return false;
			if (filter.drift && status?.drift?.status !== filter.drift) return false;
			return !text || `${stack.display} ${stack.services.map((s) => s.service).join(" ")}`.toLowerCase().includes(text);
		};
		const groups = info.map.groups
			.map((group) => ({ ...group, stacks: group.stacks.filter(matches) }))
			.filter((group) => group.stacks.length > 0);
		const facts = [
			`${plural(totals.stacks, "stack")}${totals.stages > 0 ? ` in ${plural(totals.stages, "stage")}` : ""}`,
			plural(totals.resources, "resource"),
			totals.all > 0 ? `${Math.round((totals.traced / totals.all) * 100)}% traced to source` : "nothing to trace yet",
			`${plural(totals.files, "source file")} creating resources`,
		];

		return html`
			<div class="page-head"><div><h1>Applications</h1><p>${facts.join(" · ")}</p></div></div>
			${awsPanel(state)}
			${(info.aws.connected || statuses.size > 0) && statusFilters(info.statuses, filter)}
			${info.map.services.length > 0 && serviceMix(info.map)}
			<div class="toolbar">
				<input id="search" type="search" placeholder="Filter stacks or services" aria-label="Filter stacks or services" value="${filter.text}" data-input="search" />
				${(filter.sync || filter.health || filter.drift) && html`<button class="ghost" data-act="clearFilters">Clear filters</button>`}
				${info.aws.checking && sweepProgress(info.aws.checking)}
				<span class="legend"><span class="depends-on">depends on</span><span class="used-by">used by</span></span>
			</div>
			${groups.length === 0 && html`<div class="empty"><h2>No stack matches</h2></div>`}
			${groups.map(
				(
					group,
				) => html`<h2 class="group-title">${group.name}<span class="sub">${plural(group.stacks.length, "stack")}</span></h2>
					<div class="cards">${bySeverity(group.stacks, statuses).map((stack) => stackCard(stack, statuses.get(stack.path), info.aws))}</div>`,
			)}`;
	}

	function statusFilters(statuses, filter) {
		const answerOf = (status, key) => (key === "drift" ? status.drift?.status : status[key]);
		const count = (key, value) => statuses.filter((s) => answerOf(s, key) === value).length;
		const stat = (key, value, badge) => {
			const on = filter[key] === value;
			return html`<button class="stat ${on && "on"}" data-act="filter" data-key="${key}" data-value="${value}" aria-pressed="${on}">${badge}<span class="n">${count(key, value)}</span></button>`;
		};
		return html`<div class="summary">
			${["Synced", "OutOfSync", "Missing"].map((value) => stat("sync", value, ui.syncBadge(value)))}
			${["Healthy", "Progressing", "Degraded"].map((value) => stat("health", value, ui.healthBadge(value)))}
			${stat("drift", "Drifted", ui.driftBadge("Drifted"))}
		</div>`;
	}

	function serviceMix({ services, totals }) {
		const largest = Math.max(...services.map((s) => s.count));
		const hidden = totals.services - services.length;
		return html`<section class="panel mix" aria-label="Service mix">
			<div class="mix-title">Service mix<span class="dim">${plural(totals.services, "AWS service")}${hidden > 0 && `, largest ${services.length} shown`}</span></div>
			${services.map(
				({ service, count }) => html`<div class="mix-row" title="${serviceName(service)}: ${plural(count, "resource")}">
					${tile(service, "s")}<span class="trunc">${serviceName(service)}</span><span class="dim">${count.toLocaleString()}</span>
					<span class="bar"><i style="width: ${(count / largest) * 100}%"></i></span></div>`,
			)}</section>`;
	}

	function sweepProgress({ done, total }) {
		const percent = Math.round((done / Math.max(1, total)) * 100);
		return html`<span class="dim">Checking ${done} of ${total} stacks</span><span class="progress"><i style="width: ${percent}%"></i></span>`;
	}

	/** What needs attention first, then the largest stacks. */
	function bySeverity(stacks, statuses) {
		const RANK = { Degraded: 0, Progressing: 1, Missing: 3, Unknown: 4 };
		const rank = ({ path }) => {
			const status = statuses.get(path);
			if (!status) return 6;
			return RANK[status.health] ?? (status.sync === "OutOfSync" || status.drift?.status === "Drifted" ? 2 : 5);
		};
		return [...stacks].sort((a, b) => rank(a) - rank(b) || b.resources - a.resources);
	}

	function stackCard(stack, status, aws) {
		const hiddenServices = stack.serviceCount - stack.services.length;
		const relations = [
			stack.dependsOn.length > 0 && `depends on ${stack.dependsOn.length}`,
			stack.usedBy.length > 0 && `used by ${stack.usedBy.length}`,
		].filter(Boolean);
		const badges = status
			? html`${ui.syncBadge(status.sync)}${ui.healthBadge(status.health)}${status.drift?.status === "Drifted" && ui.driftBadge("Drifted")}`
			: isChecking(aws) && ui.checkingBadge();
		return html`<button class="stack-card ${ui.toneOf(status)}" data-act="stack" data-path="${stack.path}" data-card>
			<span class="name" title="${stack.display}">${stack.name}</span>
			${stack.display !== stack.name && html`<span class="path">${stack.display}</span>`}
			${badges && html`<span class="badges">${badges}</span>`}
			${gapNote(status)}
			<span class="services">${stack.services.map(({ service, count }) => html`<span title="${serviceName(service)}: ${count}">${tile(service, "s")}${count}</span>`)}${hiddenServices > 0 && html`<span>+${hiddenServices}</span>`}</span>
			<span class="meta">
				<span>${plural(stack.resources, "resource")}${status?.changes > 0 && html` · <b>${plural(status.changes, "change")}</b> pending`}</span>
				${relations.length > 0 && html`<span>${relations.join(" · ")}</span>`}
				${status?.lastUpdated && html`<span>deployed ${timeAgo(status.lastUpdated)}</span>`}
			</span>
		</button>`;
	}

	/** One line saying what couldn't be read; the full list is in the tooltip. */
	function gapNote(status) {
		const gaps = [status?.error, ...(status?.warnings ?? [])].filter(Boolean);
		if (gaps.length === 0) return "";
		return html`<span class="gap" title="${gaps.join("\n")}">${icon("alert")}<span>${gaps[0]}${gaps.length > 1 && ` (+${gaps.length - 1})`}</span></span>`;
	}

	// ---- Out of sync ----

	function outOfSyncPage(state) {
		const { info } = state;
		const head = html`<div class="page-head"><div><h1>Out of sync</h1><p>Stacks whose deployed template differs from what the code synthesizes now. Asset hashes are ignored. Changes made outside CloudFormation are shown as drift on each stack's page.</p></div></div>
			${awsPanel(state)}`;
		if (!info.aws.connected && info.statuses.length === 0) return head;
		return html`${head}${part(state.outOfSync, (stacks) =>
			stacks.length > 0 ? stacks.map((stack) => outOfSyncStack(state, stack)) : nothingOutOfSync(info),
		)}`;
	}

	function nothingOutOfSync({ aws, statuses, map, environment }) {
		const known = statuses.filter((s) => s.sync !== "Unknown").length;
		if (isChecking(aws)) return html`<div class="empty spin">${icon("progress")}<h2>Still checking…</h2></div>`;
		if (known < map.totals.stacks) {
			return html`<div class="empty">${icon("question")}<h2>Nothing known to be out of sync</h2>
				<p>${known} of ${plural(map.totals.stacks, "stack")} could be compared. The cards on Applications say what is missing.</p></div>`;
		}
		return html`<div class="empty">${icon("check")}<h2>Everything deployed matches the code</h2><p>${plural(known, "stack")} checked for ${environment}.</p></div>`;
	}

	function outOfSyncStack(state, stack) {
		const { resources, replacements } = stack.totals;
		return html`<section class="panel">
			<div class="panel-head">
				${ui.stackLink(stack.stackPath, stack.displayName, "link title")}${ui.healthBadge(stack.health)}
				<span class="dim">${plural(resources, "change")}${replacements > 0 && html`, <b class="critical">${replacements} replaced</b>`}${stack.lastUpdated && ` · deployed ${timeAgo(stack.lastUpdated)}`}</span>
			</div>
			${changesTable(state, stack.changes, stack.stackPath, 10)}
			<div class="panel-body">${ui.command(stack.deployCommand, "sync")}</div>
		</section>`;
	}

	function changesTable(state, changes, stackPath, limit) {
		return html`<table><thead><tr><th>Change</th><th>Resource</th><th>Properties</th><th>Code</th></tr></thead>
			${ui.rows(state, `changes ${stackPath}`, changes, limit, (change) => {
				const action = change.replacement ? "replace" : change.action.toLowerCase();
				return html`<tr>
					<td><span class="tag ${action}">${action}</span></td>
					<td>${ui.resourceCell(change, stackPath, html`<span class="dim">${change.resourceType}</span>`)}</td>
					<td class="dim">${change.properties.join(", ") || "—"}</td>
					<td>${ui.codeCell(change)}</td></tr>`;
			})}</table>`;
	}

	// ---- Deploy events ----

	function eventsPage(state) {
		const { info, events, eventsHours } = state;
		const label = (hours) => `Last ${hours < 24 ? `${hours} h` : `${hours / 24} d`}`;
		const controls = html`<span class="spacer"></span>
			<select id="hours" data-input="hours" aria-label="How far back">${EVENT_HOURS.map((h) => html`<option value="${h}" ${h === eventsHours && "selected"}>${label(h)}</option>`)}</select>
			<button class="ghost" data-act="reloadEvents" ${events?.loading && "disabled"}>${icon("refresh")}Reload</button>`;
		const head = html`<div class="page-head"><div><h1>Deploy events</h1><p>CloudFormation events across every stack${info.environment && ` of ${info.environment}`}, pinned to the line that created each resource.</p></div>${info.aws.connected && controls}</div>
			${awsPanel(state)}`;
		if (!info.aws.connected) return head;
		return html`${head}${part(events, ({ events: rows, total, skipped }) => [
			skipped.length > 0 &&
				callout(
					"warning",
					`Couldn't read deploy events for ${plural(skipped.length, "stack")}: ${skipped.join(", ")}.`,
				),
			total > rows.length &&
				callout("info", `Showing the latest ${rows.length} of ${total} events. A shorter window shows all of its own.`),
			rows.length > 0
				? eventsTable(state, rows)
				: html`<div class="empty">${icon("events")}<h2>No deploys in this window</h2></div>`,
		])}`;
	}

	function eventsTable(state, events) {
		// A resource whose last event is hours old isn't moving any more.
		const recent = (event) => Date.now() - new Date(event.time) < 3600_000;
		return html`<div class="panel"><table><thead><tr><th>When</th><th>Status</th><th>Resource</th><th>Code</th></tr></thead>
			${ui.rows(
				state,
				"events",
				events,
				LONG_TABLE,
				(event) => html`<tr>
					<td class="nowrap" title="${new Date(event.time).toLocaleString()}">${timeAgo(event.time)}</td>
					<td>${ui.cfnBadge(event.status, recent(event))}</td>
					<td>${ui.resourceCell(event, event.stackPath, html`${ui.stackLink(event.stackPath, event.stackPath.slice(1), "link dim")}${event.reason && html`<div class="reason">${event.reason}</div>`}`)}</td>
					<td>${ui.codeCell(event)}</td></tr>`,
			)}</table></div>`;
	}

	// ---- One stack ----

	const CAME_FROM = { apps: "Applications", "out-of-sync": "Out of sync", events: "Deploy events" };

	function stackPage(state) {
		const { info, route } = state;
		const back = html`<div class="crumb"><button class="link" data-act="go" data-page="${route.from}">${CAME_FROM[route.from]}</button> / ${route.stack.slice(1)}</div>`;
		const card = stacksOf(info).find((s) => s.path === route.stack);
		if (!card) {
			return html`${back}<div class="empty">${icon("ghost")}<h2>Not in this synth</h2><p>${route.stack.slice(1)} isn't a stack of the app${info.environment && ` in ${info.environment}`}.</p></div>`;
		}
		const status = info.statuses.find((s) => s.stackPath === card.path);
		const { live, code } = state.stack ?? {};
		return html`${back}
			${stackHead(card, status, live?.value, info.aws)}
			${dependencies(card)}
			${awsPanel(state)}
			${status && stackStatus(status, live?.value)}
			${info.aws.connected && part(live, (detail) => deployState(detail, state))}
			${info.aws.connected && status?.drift && drift(state, status.drift)}
			${status?.services.length > 0 && ecsServices(status.services)}
			${status?.alarms.length > 0 && alarms(status.alarms)}
			${info.aws.connected && metrics(state.stack)}
			${part(code, ({ resources }) => resourcesTable(state, live?.value?.resources ?? [], resources, card.path))}
			${live?.value && logs(state.stack)}`;
	}

	function stackHead(card, status, detail, aws) {
		return html`<div class="page-head">
			<div><h1>${card.name}</h1><p>${card.display}${status?.cfnStatus && html` · <span class="mono">${status.cfnStatus}</span>`}${status?.lastUpdated && ` · deployed ${timeAgo(status.lastUpdated)}`}</p></div>
			<span class="spacer"></span>
			${status ? html`${ui.syncBadge(status.sync)}${ui.healthBadge(status.health)}${status.drift?.status === "Drifted" && ui.driftBadge("Drifted")}` : isChecking(aws) && ui.checkingBadge()}
			<button class="ghost" data-act="inspect" data-path="${card.path}" title="Where the stack comes from, its values, and what an edit would change">${icon("inspect")}Inspect</button>
			${detail?.consoleUrl && html`<button class="ghost" data-act="openConsole" data-url="${detail.consoleUrl}" title="Open the stack in the AWS console">${icon("external")}CloudFormation</button>`}
		</div>`;
	}

	function dependencies({ dependsOn, usedBy }) {
		const list = (label, paths) =>
			paths.length > 0 &&
			html`<span class="dim">${label}</span>${paths.map((p) => ui.stackLink(p, p.slice(1), "chip"))}`;
		return (
			dependsOn.length + usedBy.length > 0 &&
			html`<div class="dependencies">${list("Depends on", dependsOn)}${list("Used by", usedBy)}</div>`
		);
	}

	/** Why the stack isn't healthy, and what couldn't be read, so an "Unknown" always comes with a reason. */
	function stackStatus(status, detail) {
		const list = (items) => html`<ul>${items.map((item) => html`<li>${item}</li>`)}</ul>`;
		const gaps = new Set([status.error, ...status.warnings, ...(detail?.warnings ?? [])].filter(Boolean));
		return html`
			${gaps.size > 0 && callout("warning", html`<b>Some of this stack couldn't be read</b>${list([...gaps])}`)}
			${status.reasons.length > 0 && callout(ui.toneOf(status), html`<b>Why ${status.health.toLowerCase()}</b>${list(status.reasons)}`)}`;
	}

	/** The last failed deploy, and what the next one would change. */
	function deployState(detail, state) {
		const { info } = state;
		const { path, code } = state.stack;
		const deployCommand = code?.value?.deployCommand;
		const failures =
			detail.failures.length > 0 &&
			html`<h2>Last deploy failed here</h2><div class="panel"><table><tbody>${detail.failures.map(
				(failure) => html`<tr><td>${ui.cfnBadge(failure.status)}</td>
					<td><span class="trunc" title="${failure.constructPath}">${ui.shortPath(failure.constructPath, path) || failure.logicalId}</span><div class="reason">${failure.reason}</div></td>
					<td>${ui.codeCell(failure)}</td></tr>`,
			)}</tbody></table></div>`;
		if (detail.status === "not-deployed") {
			return html`<h2>Sync</h2>${callout("serious", html`This stack isn't deployed${info.environment && ` in ${info.environment}`}.${deployCommand && ui.command(deployCommand)}`)}`;
		}
		if (!detail.changes) return html`${failures}${detail.error && callout("warning", detail.error)}`;
		if (detail.changes.length === 0) {
			return html`${failures}<h2>Sync</h2>${callout("good", html`${ui.syncBadge("Synced")} The deployed template matches the code.`)}`;
		}
		return html`${failures}
			<h2>Out of sync <span class="sub">${plural(detail.changes.length, "resource")} would change on the next deploy</span></h2>
			<div class="panel">${changesTable(state, detail.changes, path, LONG_TABLE)}
				${deployCommand && html`<div class="panel-body">${ui.command(deployCommand, "sync")}</div>`}</div>`;
	}

	/** What was changed outside CloudFormation. Checked only when asked. */
	function drift(state, { status, checkedAt, beforeDeploy }) {
		const { path, drift: slot } = state.stack;
		const checking = state.info.driftChecks.includes(path);
		const when = checkedAt && `Last check ${timeAgo(checkedAt)}${beforeDeploy ? ", before the last deploy" : ""}`;
		return html`<h2>Drift <span class="sub">Changes made outside CloudFormation</span></h2><div class="panel">
			<div class="panel-head">${ui.driftBadge(status)}${when && html`<span class="dim">${when}</span>`}<span class="spacer"></span>
				<button class="ghost ${checking && "spin"}" data-act="checkDrift" data-path="${path}" ${checking && "disabled"} title="Run CloudFormation drift detection on this stack. Changes no resource.">${icon(checking ? "progress" : "refresh")}${checking ? "Checking drift" : "Check drift"}</button></div>
			${!checking && slot?.error && html`<div class="panel-body critical">${slot.error}</div>`}
			${slot?.value && driftReport(state, slot.value)}</div>`;
	}

	function driftReport(state, { resources, compared, notCompared, warnings }) {
		const { path } = state.stack;
		const skipped = notCompared.reduce((sum, { count }) => sum + count, 0);
		const types = notCompared.map(({ type, count }) => (count > 1 ? `${type} (${count})` : type)).join(", ");
		// An absent side has no value; JSON null would be shown as the text.
		const value = (text) => (text === undefined ? html`<span class="dim">not set</span>` : html`<code>${text}</code>`);
		return html`${
			resources.length > 0 &&
			html`<table><thead><tr><th>Drift</th><th>Resource</th><th>Expected → actual</th><th>Code</th></tr></thead>
			${ui.rows(state, "drift", resources, LONG_TABLE, (resource) => {
				const [tone, label] = resource.deleted ? ["delete", "deleted"] : ["update", "modified"];
				return html`<tr><td><span class="tag ${tone}">${label}</span></td>
					<td>${ui.resourceCell(resource, path, html`<span class="dim">${resource.type}</span>`)}</td>
					<td>${resource.properties.map(({ path: property, expected, actual }) => html`<div class="reason"><b>${property.replace(/^\//, "")}</b> ${value(expected)} → ${value(actual)}</div>`)}</td>
					<td>${ui.codeCell(resource)}</td></tr>`;
			})}</table>`
		}
			<div class="panel-body dim">
				<div>${plural(compared, "resource")} compared${skipped > 0 && html` · <span title="${types}">${skipped} not compared</span>`}</div>
				${warnings.map((warning) => html`<div class="warning">${warning}</div>`)}
				${resources.length > 0 && html`<div>A deploy only updates resources whose template changed, so it may not revert drift.</div>`}
			</div>`;
	}

	function ecsServices(services) {
		const ROLLOUT = { COMPLETED: ["good", "check"], FAILED: ["critical", "broken"] };
		return html`<h2>ECS services</h2><div class="services-grid">${services.map((service) => {
			const [tone, name] = ROLLOUT[service.rollout] ?? ["info", "progress"];
			const label = service.rollout?.toLowerCase().replaceAll("_", " ");
			const percent = service.desired > 0 ? Math.min(100, (service.running / service.desired) * 100) : 100;
			return html`<div class="ecs">
				<div class="cell-main">${tile("ecs", "s")}<b class="trunc" title="${service.constructPath}">${service.name}</b></div>
				<div class="tasks"><span><b>${service.running}</b> / ${service.desired} tasks</span>${label && ui.badge(tone, name, label, { spin: name === "progress" })}</div>
				<span class="bar ${service.running < service.desired && "short"}"><i style="width: ${percent}%"></i></span></div>`;
		})}</div>`;
	}

	function alarms(list) {
		const STATE = { ALARM: ["critical", "alert", "Alarm"], OK: ["good", "check", "OK"] };
		const firing = list.filter((alarm) => alarm.state === "ALARM");
		const others = list.filter((alarm) => alarm.state !== "ALARM");
		return html`<h2>Alarms <span class="sub">${firing.length} firing of ${list.length}</span></h2>
			<div class="panel"><table><tbody>${[...firing, ...others].map((alarm) => {
				const [tone, name, label] = STATE[alarm.state] ?? ["unknown", "question", "No data"];
				return html`<tr><td class="nowrap">${ui.badge(tone, name, label)}</td>
					<td><span class="trunc" title="${alarm.name}">${alarm.name}</span>${alarm.state === "ALARM" && alarm.reason && html`<div class="reason">${alarm.reason}</div>`}</td>
					<td class="dim nowrap">${timeAgo(alarm.since)}</td></tr>`;
			})}</tbody></table></div>`;
	}

	function metrics(stack) {
		const { value, error } = stack?.metrics ?? {};
		if (error) return html`<h2>Metrics</h2>${callout("warning", error)}`;
		if (!value?.length) return "";
		return html`<h2>Metrics <span class="sub">last 3 hours, 5-minute points</span></h2><div class="charts">${value.map(
			(series, i) => {
				// The L1 id at the end (Resource, Service) says little; name the construct around it.
				const owner = ui.shortPath(series.resource, stack.path).split("/").slice(0, -1).join("/") || series.resource;
				return html`<div class="chart"><div class="t">${series.label}</div><div class="owner" title="${series.resource}">${owner}</div>
					<div class="last">${ui.formatValue(series.points.at(-1)?.value, series.unit)}</div><div class="plot" data-chart="${i}"></div></div>`;
			},
		)}</div>`;
	}

	/** What is deployed when AWS answered, else what the code creates. */
	function resourcesTable(state, deployed, inCode, stackPath) {
		const live = deployed.length > 0;
		const rows = live ? deployed : inCode;
		if (rows.length === 0) return "";
		return html`<h2>Resources <span class="sub">${rows.length}${!live && " in the code"}</span></h2><div class="panel"><table>
			<thead><tr><th>Resource</th>${live && html`<th class="wide">Physical id</th><th>Status</th>`}<th>Code</th></tr></thead>
			${ui.rows(
				state,
				"resources",
				rows,
				LONG_TABLE,
				(r) => html`<tr>
					<td>${ui.resourceCell(r, stackPath, html`<span class="dim">${r.type}</span>`)}</td>
					${
						live &&
						html`<td class="wide"><div class="code-cell"><span class="trunc mono dim" title="${r.physicalId}">${r.physicalId ?? "—"}</span>${r.consoleUrl && html`<button class="icon-btn" data-act="openConsole" data-url="${r.consoleUrl}" title="Open in the AWS console" aria-label="Open in the AWS console">${icon("external")}</button>`}</div></td>
					<td>${ui.cfnBadge(r.status)}</td>`
					}
					<td>${ui.codeCell(r)}</td></tr>`,
			)}</table></div>`;
	}

	function logs({ live, logGroup, logs: loaded }) {
		const groups = live.value.logGroups;
		if (groups.length === 0) return "";
		const body = () => {
			if (!loaded) return html`<div class="panel-body dim">Loads the last hour from CloudWatch Logs.</div>`;
			if (loaded.error) return html`<div class="panel-body critical">${loaded.error}</div>`;
			if (!loaded.value) return html`<div class="panel-body dim">Loading…</div>`;
			if (loaded.value.length === 0) return html`<div class="panel-body dim">Nothing logged in the last hour.</div>`;
			// Log lines keep their whitespace, so no line breaks around the rows.
			const rows = loaded.value.map(
				(event) =>
					html`<div><span class="ts">${new Date(event.time).toLocaleTimeString()}</span>${event.message}</div>`,
			);
			return html`<div class="logs" tabindex="0" data-scroll="logs">${rows}</div>`;
		};
		return html`<h2>Logs</h2><div class="panel">
			<div class="panel-head"><select id="log-group" data-input="log-group" aria-label="Log group">${groups.map((name) => html`<option value="${name}" ${name === logGroup && "selected"}>${name}</option>`)}</select>
				<button class="ghost" data-act="loadLogs" ${loaded?.loading && "disabled"}>${icon("refresh")}${loaded ? "Reload" : "Load last hour"}</button></div>
			${body()}</div>`;
	}

	Object.assign(ui, { header, page, stacksOf });
})();
