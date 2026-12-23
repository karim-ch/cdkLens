/** One user-code frame from a resource's creation stack trace. */
export interface SourceFrame {
	file: string;
	line: number;
	/** 1-based. Python frames have none and report 1, the start of the line. */
	column: number;
	/** Function name as the runtime reported it, e.g. "new MyStack" (V8) or "__init__" (Python). */
	fn: string;
}

/** A synthesized CloudFormation resource (an L1 construct). */
export interface CfnResource {
	path: string;
	logicalId: string;
	type: string;
	/** The deployable stack. A nested stack's resources belong to the stack that deploys it. */
	stackPath: string;
	/** Construct path of the innermost NestedStack holding this resource. Undefined at the top of the stack. */
	nestedStack?: string;
	/** User frames only, innermost first. Empty when created entirely inside libraries. */
	frames: SourceFrame[];
}

export type NodeKind = "app" | "stage" | "stack" | "nested-stack" | "construct" | "resource";

export interface ConstructNode {
	id: string;
	path: string;
	fqn?: string;
	/** CloudFormation type when this node is itself an L1 resource. */
	cfnType?: string;
	/** Resolved CloudFormation props as CDK rendered them (L1 only). */
	cfnProps?: Record<string, unknown>;
	children: ConstructNode[];
	/** Number of L1 resources at or below this node. */
	resourceCount: number;
	kind: NodeKind;
	/** Nearest enclosing stack path, set for everything at or below a stack. */
	stackPath?: string;
}

/** A NestedStack: its own template, deployed as a CloudFormation stack by its parent's template. */
export interface NestedStackInfo {
	/** Construct path of the NestedStack. */
	path: string;
	/** Logical id of its AWS::CloudFormation::Stack resource, in the template that contains it. */
	logicalId: string;
	/** Construct path of the NestedStack that contains this one. Undefined when the stack itself does. */
	parent?: string;
	templateFile: string;
}

export interface StackInfo {
	path: string;
	artifactId: string;
	displayName: string;
	templateFile: string;
	/** Name of the deployed CloudFormation stack. */
	stackName: string;
	/** Undefined when the stack is environment-agnostic. */
	account?: string;
	region?: string;
	/** Paths of stacks this one depends on. */
	dependencies: string[];
	/** Nested stacks at any depth. */
	nested: NestedStackInfo[];
}

export interface AssemblyModel {
	outdir: string;
	root: ConstructNode;
	stacks: Map<string, StackInfo>;
	resources: Map<string, CfnResource>;
	/** "<file>:<line>" -> paths of resources whose creation chain passes through that line. */
	frameIndex: Map<string, string[]>;
}
