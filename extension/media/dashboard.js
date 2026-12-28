// The dashboard page: keeps its state, asks the extension for data, and renders
// the pages from dashboard-pages.js. The extension pushes a new "state" whenever
// something moves; everything else is a request with one response.
(() => {
	const { vscode, html } = window.cdklens;
	const ui = window.cdklens.dashboard;

	const state = {
		/** The last "state" message: app, synth, map, environments, AWS and stack statuses. */
		info: undefined,
		/** `from` is the page a stack was opened from, to go back to. */
		route: { page: "apps", stack: undefined, from: "apps" },
		filter: { text: "", sync: "", health: "", drift: "" },
		/** An action that failed, shown until the next one. */
		notice: undefined,
		/** The long tables shown whole, by name. Forgotten on the next page. */
		expanded: new Set(),
		eventsHours: 72,
		// Parts that load on their own, each { loading, value, error }.
		outOfSync: undefined,
		events: undefined,
		/** The stack on screen: { path, code, live, drift, metrics, logGroup, logs }, the last ones being parts. */
		stack: undefined,
	};

	const app = document.getElementById("app");
	app.innerHTML = html`<header id="top"></header><main id="main" tabindex="-1"></main>`;
	const top = document.getElementById("top");
	const main = document.getElementById("main");

	// ---- Requests ----

	let lastId = 0;
	const waiting = new Map();

	function request(method, params = {}) {
		return new Promise((resolve, reject) => {
			const id = ++lastId;
			waiting.set(id, { resolve, reject });
			vscode.postMessage({ type: "request", id, method, params });
		});
	}

	function onResponse({ id, result, error }) {
		const { resolve, reject } = waiting.get(id) ?? {};
		waiting.delete(id);
		if (error === undefined) resolve?.(result);
		else reject?.(new Error(error));
	}

	/** Asks for something to happen. Its effect arrives as a new state; only a failure is shown here. */
	async function act(method, params) {
		state.notice = undefined;
		try {
			await request(method, params);
		} catch (err) {
			state.notice = err.message;
		}
		render();
	}

	/** Loads one part. The old value stays visible meanwhile, and only the latest request may answer. */
	async function load(owner, part, method, params) {
		const pending = { value: owner[part]?.value, loading: true };
		owner[part] = pending;
		render();
		let answer;
		try {
			answer = { value: await request(method, params) };
		} catch (err) {
			answer = { error: err.message };
		}
		if (owner[part] !== pending) return;
		owner[part] = answer;
		render();
	}

	// ---- Loading what a page shows ----

	function loadPage() {
		const { info, route } = state;
		if (!info?.map) return;
		if (route.page === "stack") loadStack(route.stack);
		if (route.page === "out-of-sync") load(state, "outOfSync", "outOfSync");
		if (route.page === "events" && info.aws.connected) loadEvents();
	}

	function loadEvents() {
		load(state, "events", "events", { hours: state.eventsHours });
	}

	async function loadStack(path) {
		if (!ui.stacksOf(state.info).some((stack) => stack.path === path)) return;
		if (state.stack?.path !== path) state.stack = { path };
		const stack = state.stack;
		load(stack, "code", "stack", { path });
		if (!state.info.aws.connected) return;
		load(stack, "drift", "drift", { path });
		load(stack, "metrics", "metrics", { path });
		await load(stack, "live", "liveStack", { path });
		const groups = stack.live.value?.logGroups ?? [];
		if (!groups.includes(stack.logGroup)) {
			stack.logGroup = groups[0];
			stack.logs = undefined;
			render();
		}
	}

	function loadLogs() {
		const { path, logGroup } = state.stack;
		load(state.stack, "logs", "logs", { path, group: logGroup });
	}

	function go(page, stack) {
		const from = state.route.page === "stack" ? state.route.from : state.route.page;
		state.route = { page, stack, from };
		state.expanded.clear();
		state.notice = undefined;
		loadPage();
		render();
		window.scrollTo(0, 0);
		// The button that was pressed is gone; keep keyboard users in the page.
		main.focus({ preventScroll: true });
	}

	const outOfSyncCount = (info) => info?.statuses.filter((status) => status.sync === "OutOfSync").length;

	/** A new state from the extension. Loads the page again when what it shows is out of date. */
	function onState(info) {
		const before = state.info;
		state.info = info;
		if (info.sameMap) info.map = before?.map;
		if (before?.environment !== info.environment || before?.app !== info.app) {
			state.stack = state.outOfSync = state.events = undefined;
		}
		const checkEnded = before?.aws.checking && !info.aws.checking;
		const outdated = before?.revision !== info.revision || before?.aws.connected !== info.aws.connected || checkEnded;
		// The out of sync list is large; while a check runs, only a new stack in it is worth asking for it again.
		const newOutOfSync = state.route.page === "out-of-sync" && outOfSyncCount(before) !== outOfSyncCount(info);
		if (outdated || newOutOfSync) loadPage();
		const path = state.route.page === "stack" ? state.stack?.path : undefined;
		if (path && before?.driftsFinished !== info.driftsFinished) load(state.stack, "drift", "drift", { path });
		render();
	}

	// ---- Rendering ----

	const shown = new Map();
	/** Replaces an element's content, only when it differs. Returns whether it did. */
	function show(element, markup) {
		const text = String(markup);
		if (shown.get(element) === text) return false;
		shown.set(element, text);
		element.innerHTML = text;
		return true;
	}

	function render() {
		const restore = keepPlace();
		show(top, ui.header(state));
		if (show(main, ui.page(state))) {
			drawCharts();
			highlight(highlighted);
		}
		restore();
	}

	/** Remembers focus, caret and scroll positions, and puts them back after the markup was replaced. */
	function keepPlace() {
		const scroll = window.scrollY;
		const scrolled = [...app.querySelectorAll("[data-scroll]")].map((el) => [el.dataset.scroll, el.scrollTop]);
		const focused = document.hasFocus() && app.contains(document.activeElement) ? document.activeElement : undefined;
		// Buttons have no id. Their data says what they do; the same button can appear twice, hence the position.
		const name = (el) => el.id || `${el.tagName} ${JSON.stringify(el.dataset)}`;
		const wanted = focused && name(focused);
		const twins = () =>
			[...app.querySelectorAll("button, input, select, [tabindex]")].filter((el) => name(el) === wanted);
		const position = focused && twins().indexOf(focused);
		const { selectionStart, selectionEnd } = focused ?? {};

		return () => {
			for (const [key, y] of scrolled) {
				const again = app.querySelector(`[data-scroll="${key}"]`);
				if (again) again.scrollTop = y;
			}
			if (window.scrollY !== scroll) window.scrollTo(0, scroll);
			if (!focused || focused.isConnected) return;
			const again = twins()[position] ?? main;
			again.focus({ preventScroll: true });
			if (typeof selectionStart === "number") again.setSelectionRange?.(selectionStart, selectionEnd);
		};
	}

	function drawCharts() {
		for (const plot of main.querySelectorAll("[data-chart]")) {
			ui.drawChart(plot, state.stack.metrics.value[Number(plot.dataset.chart)]);
		}
	}
	window.addEventListener("resize", drawCharts);

	// ---- Dependencies: the hovered or focused card, what it depends on, what uses it ----

	let highlighted;

	function highlight(stackPath) {
		highlighted = stackPath;
		const cards = [...main.querySelectorAll("[data-card]")];
		const stack = cards.length > 0 && ui.stacksOf(state.info).find((s) => s.path === stackPath);
		const related = Boolean(stack && stack.dependsOn.length + stack.usedBy.length > 0);
		main.classList.toggle("highlighting", related);
		for (const card of cards) {
			const { path } = card.dataset;
			card.classList.toggle("self", related && path === stackPath);
			card.classList.toggle("depends-on", related && stack.dependsOn.includes(path));
			card.classList.toggle("used-by", related && stack.usedBy.includes(path));
		}
	}

	const cardAt = (event) => event.target.closest?.("[data-card]")?.dataset.path;
	main.addEventListener("mouseover", (event) => highlight(cardAt(event)));
	main.addEventListener("mouseleave", () => highlight(undefined));
	main.addEventListener("focusin", (event) => highlight(cardAt(event)));

	// ---- What the user does ----

	const actions = {
		go: ({ page }) => go(page),
		stack: ({ path }) => go("stack", path),
		environment: ({ name }) => act("selectEnvironment", { name }),
		chooseEnvironment: () => act("chooseEnvironment"),
		chooseApp: () => act("chooseApp"),
		resynthesize: () => act("resynthesize"),
		checkAws: () => act("checkAws"),
		checkDrift: ({ path }) => act("checkDrift", { path }),
		inspect: ({ path }) => act("inspect", { path }),
		openSource: ({ path }) => act("openSource", { path }),
		openConsole: ({ url }) => act("openConsole", { url }),
		reloadEvents: loadEvents,
		loadLogs,
		filter: ({ key, value }) => {
			state.filter[key] = state.filter[key] === value ? "" : value;
			render();
		},
		showAll: ({ table }) => {
			state.expanded.add(table);
			render();
		},
		clearFilters: () => {
			state.filter.sync = state.filter.health = state.filter.drift = "";
			render();
		},
		copy: ({ text }, button) => {
			navigator.clipboard.writeText(text);
			button.innerHTML = ui.icon("check");
			setTimeout(() => {
				button.innerHTML = ui.icon("copy");
			}, 1200);
		},
	};

	app.addEventListener("click", (event) => {
		const button = event.target.closest("[data-act]");
		if (button) actions[button.dataset.act](button.dataset, button);
	});

	app.addEventListener("input", (event) => {
		if (event.target.dataset.input !== "search") return;
		state.filter.text = event.target.value;
		render();
	});

	app.addEventListener("change", (event) => {
		const { input } = event.target.dataset;
		if (input === "hours") {
			state.eventsHours = Number(event.target.value);
			loadEvents();
		} else if (input === "log-group") {
			state.stack.logGroup = event.target.value;
			state.stack.logs = undefined;
			loadLogs();
		}
	});

	window.addEventListener("message", ({ data: message }) => {
		if (message.type === "response") onResponse(message);
		if (message.type === "state") onState(message);
		if (message.type === "open") go("stack", message.stack);
	});

	render();
	act("ready");
})();
