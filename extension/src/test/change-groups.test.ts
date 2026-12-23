import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupChanges } from "../core/change-groups";
import type { AssemblyDiff, ResourceChange } from "../core/diff";

const change = (rest: Partial<ResourceChange> = {}): ResourceChange => ({
	logicalId: "Fn",
	resourceType: "AWS::Lambda::Function",
	action: "UPDATE",
	replacement: false,
	properties: ["MemorySize"],
	...rest,
});
const diffOf = (stacks: Record<string, ResourceChange[]>): AssemblyDiff => ({
	stacks: Object.entries(stacks).map(([stackPath, resources]) => ({
		stackPath,
		displayName: stackPath.slice(1),
		status: "changed",
		resources,
	})),
	totals: { stacks: 0, resources: Object.values(stacks).flat().length, replacements: 0 },
});

describe("groupChanges", () => {
	it("shows the same change in many stacks once, and different ones apart", () => {
		const at = (stack: string, rest = {}) => change({ constructPath: `${stack}/Api/Fn`, ...rest });
		const groups = groupChanges(
			diffOf({
				"/Dev/A": [at("/Dev/A")],
				"/Dev/B": [at("/Dev/B"), change({ logicalId: "Old", action: "DELETE", properties: [] })],
				"/Prod/A": [at("/Prod/A", { properties: ["Runtime"] }), at("/Prod/A", { replacement: true })],
			}),
		);
		assert.deepEqual(
			groups.map((g) => [g.where, g.change.properties.join(), g.stacks.map((s) => s.stackPath).join()]),
			[
				["Api/Fn", "MemorySize", "/Prod/A"],
				["Old", "", "/Dev/B"],
				["Api/Fn", "MemorySize", "/Dev/A,/Dev/B"],
				["Api/Fn", "Runtime", "/Prod/A"],
			],
		);
	});

	it("doesn't take /Dev/AB for a construct of /Dev/A", () => {
		const [group] = groupChanges(diffOf({ "/Dev/A": [change({ constructPath: "/Dev/AB/Fn" })] }));
		assert.equal(group.where, "/Dev/AB/Fn");
	});
});
