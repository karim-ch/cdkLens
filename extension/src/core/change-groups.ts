// The same change in many stacks, as one. A value in a shared construct changes
// the same resource in every stack that uses it; that is one thing to look at.

import type { AssemblyDiff, ResourceChange, StackChange } from "./diff";

export interface ChangeGroup {
	/** The change in the first stack that has it. */
	change: ResourceChange;
	/** The construct inside its stack, e.g. "Api/Handler/Resource", else the logical id. */
	where: string;
	stacks: StackChange[];
}

/** Groups equal changes, the risky ones first: replacements, then deletions, then the widest. */
export function groupChanges(diff: AssemblyDiff): ChangeGroup[] {
	const groups = new Map<string, ChangeGroup>();
	for (const stack of diff.stacks) {
		for (const change of stack.resources) {
			const where = pathInStack(change, stack);
			const key = JSON.stringify([where, change.resourceType, change.action, change.replacement, change.properties]);
			const group = groups.get(key);
			if (group) group.stacks.push(stack);
			else groups.set(key, { change, where, stacks: [stack] });
		}
	}
	const risk = ({ change }: ChangeGroup) => (change.replacement ? 0 : change.action === "DELETE" ? 1 : 2);
	return [...groups.values()].sort((a, b) => risk(a) - risk(b) || b.stacks.length - a.stacks.length);
}

function pathInStack({ constructPath, logicalId }: ResourceChange, { stackPath }: StackChange): string {
	if (!constructPath) return logicalId;
	return constructPath.startsWith(`${stackPath}/`) ? constructPath.slice(stackPath.length + 1) : constructPath;
}
