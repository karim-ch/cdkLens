// Metric charts: one series each, a 2px line, crosshair and tooltip on hover.
(() => {
	const { html } = window.cdklens;
	const HEIGHT = 120;
	const PAD = { l: 36, r: 6, t: 6, b: 18 };

	const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
	const clock = (time) => new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

	function formatValue(value, unit) {
		if (value === undefined || value === null || Number.isNaN(value)) return "—";
		if (unit === "%") return `${value.toFixed(value === 0 || value >= 10 ? 0 : value < 1 ? 2 : 1)}%`;
		if (unit === "ms") return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
		if (unit === "s") {
			if (value >= 3600) return `${(value / 3600).toFixed(1)}h`;
			return value >= 60 ? `${Math.round(value / 60)}m` : `${Math.round(value)}s`;
		}
		return compact.format(value);
	}

	/** The next round number above a value, for the top of the axis. */
	function niceMax(value) {
		if (!(value > 0)) return 1;
		const magnitude = 10 ** Math.floor(Math.log10(value));
		const step = [1, 2, 2.5, 5, 10].find((s) => s * magnitude >= value) ?? 10;
		return step * magnitude;
	}

	/** Draws a series into its placeholder, at the placeholder's width. */
	function drawChart(plot, series) {
		if (series.points.length < 2) {
			plot.innerHTML = html`<div class="no-data">No data in this window</div>`;
			return;
		}
		const width = plot.clientWidth || 320;
		const times = series.points.map((p) => p.time);
		const start = Math.min(...times);
		const end = Math.max(...times);
		const max = niceMax(Math.max(...series.points.map((p) => p.value)));
		const right = width - PAD.r;
		const bottom = HEIGHT - PAD.b;
		const x = (time) => PAD.l + ((time - start) / Math.max(1, end - start)) * (right - PAD.l);
		const y = (value) => PAD.t + (1 - value / max) * (bottom - PAD.t);

		const line = series.points
			.map((p, i) => `${i ? "L" : "M"}${x(p.time).toFixed(1)},${y(p.value).toFixed(1)}`)
			.join("");
		const area = `${line}L${right},${bottom}L${PAD.l},${bottom}Z`;
		const ticks = [0, max / 2, max];
		plot.innerHTML = html`<svg width="${width}" height="${HEIGHT}" role="img" aria-label="${series.label}, latest ${formatValue(series.points.at(-1).value, series.unit)}">
			<g class="lines">${ticks.map((v) => html`<line x1="${PAD.l}" x2="${right}" y1="${y(v)}" y2="${y(v)}"/>`)}</g>
			<g class="axis">${ticks.map((v) => html`<text x="${PAD.l - 6}" y="${y(v) + 3}" text-anchor="end">${formatValue(v, series.unit)}</text>`)}
				<text x="${PAD.l}" y="${HEIGHT - 3}">${clock(start)}</text><text x="${right}" y="${HEIGHT - 3}" text-anchor="end">${clock(end)}</text></g>
			<path class="area" d="${area}"/><path class="line" d="${line}"/>
			<line class="cross" y1="${PAD.t}" y2="${bottom}" visibility="hidden"/><circle class="dot" r="4" visibility="hidden"/>
		</svg>`;
		followPointer(plot, series, x, y);
	}

	function followPointer(plot, series, x, y) {
		const svg = plot.querySelector("svg");
		const cross = svg.querySelector(".cross");
		const dot = svg.querySelector(".dot");
		let tip;
		svg.addEventListener("mousemove", (event) => {
			const pointer = event.clientX - svg.getBoundingClientRect().left;
			const distance = (p) => Math.abs(x(p.time) - pointer);
			const nearest = series.points.reduce((best, p) => (distance(p) < distance(best) ? p : best));
			const px = x(nearest.time);
			const py = y(nearest.value);
			cross.setAttribute("x1", px);
			cross.setAttribute("x2", px);
			dot.setAttribute("cx", px);
			dot.setAttribute("cy", py);
			for (const mark of [cross, dot]) mark.setAttribute("visibility", "visible");
			tip = tip ?? plot.parentElement.appendChild(document.createElement("div"));
			tip.className = "tip";
			tip.innerHTML = html`<b>${formatValue(nearest.value, series.unit)}</b> · ${clock(nearest.time)}`;
			tip.style.left = `${plot.offsetLeft + px}px`;
			tip.style.top = `${plot.offsetTop + py - 6}px`;
		});
		svg.addEventListener("mouseleave", () => {
			for (const mark of [cross, dot]) mark.setAttribute("visibility", "hidden");
			tip?.remove();
			tip = undefined;
		});
	}

	Object.assign(window.cdklens.dashboard, { drawChart, formatValue });
})();
