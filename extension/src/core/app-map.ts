// The dashboard's map: stacks grouped by stage, what each is made of, and app-wide totals.

import type { AssemblyModel, ConstructNode } from "./model";
import { serviceOf } from "./services";

export type AppMap = ReturnType<typeof buildMap>;

/** Everything the map page shows: stacks grouped by stage, what each is made of, and totals. */
export function buildMap(model: AssemblyModel) {
	const dependents = new Map<string, string[]>();
	for (const stack of model.stacks.values()) {
		for (const dependency of stack.dependencies) {
			dependents.set(dependency, [...(dependents.get(dependency) ?? []), stack.path]);
		}
	}

	const stackCard = (node: ConstructNode) => {
		const info = model.stacks.get(node.path);
		const mix = countByService(model, (resource) => resource.stackPath === node.path);
		return {
			path: node.path,
			name: node.id,
			display: info?.displayName ?? node.path.slice(1),
			resources: sum(mix.values()),
			services: largest(mix, 6),
			serviceCount: mix.size,
			dependsOn: info?.dependencies ?? [],
			usedBy: dependents.get(node.path) ?? [],
		};
	};

	// Stacks directly under the app go in an "App" group; stacks inside a Stage go in that stage's group.
	type Group = { name: string; path: string; stacks: ReturnType<typeof stackCard>[] };
	const groups: Group[] = [{ name: "App", path: "/", stacks: [] }];
	const collect = (node: ConstructNode, group: Group) => {
		for (const child of node.children) {
			if (child.kind === "stage") {
				const stageGroup: Group = { name: child.id, path: child.path, stacks: [] };
				groups.push(stageGroup);
				collect(child, stageGroup);
			} else if (child.kind === "stack") {
				group.stacks.push(stackCard(child));
				collect(child, group);
			} else if (child.kind === "construct") {
				collect(child, group);
			}
		}
	};
	collect(model.root, groups[0]);

	const resources = [...model.resources.values()];
	const appMix = countByService(model, () => true);
	const nonEmpty = groups.filter((g) => g.stacks.length > 0);
	return {
		groups: nonEmpty.map((g) => ({ ...g, stacks: g.stacks.sort((a, b) => b.resources - a.resources) })),
		totals: {
			stages: nonEmpty.filter((g) => g.path !== "/").length,
			stacks: model.stacks.size,
			resources: sum(appMix.values()),
			services: appMix.size,
			traced: resources.filter((r) => r.frames.length > 0).length,
			all: resources.length,
			files: new Set(resources.flatMap((r) => r.frames.map((f) => f.file))).size,
		},
		services: largest(appMix, 12),
	};
}

function countByService(model: AssemblyModel, include: (resource: { stackPath: string }) => boolean) {
	const counts = new Map<string, number>();
	for (const resource of model.resources.values()) {
		if (!include(resource)) continue;
		const service = serviceOf(resource.type) ?? "other";
		counts.set(service, (counts.get(service) ?? 0) + 1);
	}
	return counts;
}

function largest(counts: Map<string, number>, limit: number) {
	return [...counts]
		.sort((a, b) => b[1] - a[1])
		.slice(0, limit)
		.map(([service, count]) => ({ service, count }));
}

function sum(values: Iterable<number>): number {
	let total = 0;
	for (const value of values) total += value;
	return total;
}
