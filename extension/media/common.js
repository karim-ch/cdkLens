// Helpers shared by the cdkLens webviews (inspector and dashboard).
(() => {
	// Outside VS Code, for example when opening a page in a browser to work on the
	// styles, messages are just logged.
	const vscode =
		typeof acquireVsCodeApi === "function"
			? acquireVsCodeApi()
			: { postMessage: (message) => console.log("postMessage", message) };

	// ---- HTML ----

	const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
	const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ENTITIES[c]);

	class SafeHtml {
		constructor(text) {
			this.text = text;
		}
		toString() {
			return this.text;
		}
	}

	/**
	 * Tagged template for markup. Interpolated values are escaped, except other
	 * html`` results and arrays of them, so views can be composed freely:
	 *
	 *   html`<li title="${name}">${icon} ${name}</li>`
	 *
	 * null, undefined, false and "" render as nothing, which keeps conditionals short:
	 *
	 *   html`${isShared && html`<span class="pill warn">Shared</span>`}`
	 */
	function html(strings, ...values) {
		let out = strings[0];
		values.forEach((value, i) => {
			out += fragment(value) + strings[i + 1];
		});
		return new SafeHtml(out);
	}

	/** Trusted markup that html`` must not escape, such as icon SVG defined in code. */
	function raw(text) {
		return new SafeHtml(String(text));
	}

	function fragment(value) {
		if (value === undefined || value === null || value === false || value === "") return "";
		if (value instanceof SafeHtml) return value.text;
		if (Array.isArray(value)) return value.map(fragment).join("");
		return escapeHtml(value);
	}

	// ---- AWS services ----

	// Official AWS icon category colors, used for services without a bundled icon.
	const CATEGORIES = [
		["#ED7100", "compute", ["lambda", "ec2", "ecs", "ecr", "eks", "batch", "autoscaling", "applicationautoscaling"]],
		["#7AA116", "storage", ["s3", "efs", "backup", "fsx"]],
		["#C925D1", "database", ["dynamodb", "rds", "elasticache", "docdb", "neptune", "memorydb"]],
		["#E7157B", "integration", ["sqs", "sns", "events", "stepfunctions", "apigateway", "apigatewayv2", "pipes"]],
		["#DD344C", "security", ["iam", "secretsmanager", "kms", "certificatemanager", "wafv2", "cognito", "guardduty"]],
		["#8C4FFF", "networking", ["vpc", "elasticloadbalancingv2", "cloudfront", "route53"]],
		["#8C4FFF", "analytics", ["kinesis", "firehose", "glue", "athena"]],
		["#E7157B", "management", ["cloudwatch", "logs", "ssm", "cloudformation", "chatbot", "cdk", "scheduler"]],
		["#01A88D", "machine learning", ["sagemaker", "bedrock"]],
	];
	const colorOf = {};
	for (const [color, , services] of CATEGORIES) for (const service of services) colorOf[service] = color;

	// Tile monograms where the first three letters of the namespace would be unreadable.
	const MONOGRAMS = {
		elasticloadbalancingv2: "ELB",
		certificatemanager: "ACM",
		secretsmanager: "SM",
		applicationautoscaling: "AAS",
		cloudformation: "CFN",
		apigateway: "API",
		stepfunctions: "SFN",
		cloudfront: "CF",
		route53: "R53",
		elasticache: "EC",
	};

	// CloudFormation namespace (lowercased) -> the product name people know.
	const NAMES = {
		s3: "Amazon S3",
		lambda: "AWS Lambda",
		dynamodb: "Amazon DynamoDB",
		sqs: "Amazon SQS",
		sns: "Amazon SNS",
		apigateway: "Amazon API Gateway",
		apigatewayv2: "API Gateway v2",
		iam: "AWS IAM",
		secretsmanager: "Secrets Manager",
		ec2: "Amazon EC2",
		vpc: "Amazon VPC",
		rds: "Amazon RDS",
		ecs: "Amazon ECS",
		ecr: "Amazon ECR",
		eks: "Amazon EKS",
		elasticloadbalancingv2: "Elastic Load Balancing",
		elasticloadbalancing: "Classic Load Balancer",
		cloudfront: "Amazon CloudFront",
		route53: "Route 53",
		certificatemanager: "Certificate Manager",
		kms: "AWS KMS",
		logs: "CloudWatch Logs",
		cloudwatch: "Amazon CloudWatch",
		events: "Amazon EventBridge",
		scheduler: "EventBridge Scheduler",
		pipes: "EventBridge Pipes",
		stepfunctions: "Step Functions",
		ssm: "Systems Manager",
		wafv2: "AWS WAF",
		efs: "Amazon EFS",
		elasticache: "ElastiCache",
		backup: "AWS Backup",
		cognito: "Amazon Cognito",
		kinesis: "Amazon Kinesis",
		kinesisfirehose: "Data Firehose",
		glue: "AWS Glue",
		athena: "Amazon Athena",
		applicationautoscaling: "Application Auto Scaling",
		autoscaling: "EC2 Auto Scaling",
		chatbot: "AWS Chatbot",
		cloudformation: "CloudFormation",
		sagemaker: "Amazon SageMaker",
		bedrock: "Amazon Bedrock",
		codeartifact: "CodeArtifact",
		codebuild: "CodeBuild",
		codepipeline: "CodePipeline",
		docdb: "Amazon DocumentDB",
		opensearchservice: "OpenSearch",
		servicediscovery: "Cloud Map",
		guardduty: "GuardDuty",
		cdk: "CDK",
	};

	function serviceName(service) {
		return NAMES[service] ?? service;
	}

	/** A square service tile: the official icon when there is one, otherwise a colored monogram. */
	function tile(service, size = "") {
		const iconUrl = window.CDKLENS_ICONS?.[service];
		const className = `tile ${size}`.trim();
		const name = service ? serviceName(service) : "";
		if (iconUrl) return html`<span class="${className}" title="${name}"><img src="${iconUrl}" alt="" /></span>`;
		const monogram = service ? (MONOGRAMS[service] ?? service.slice(0, 3)) : "<>";
		const color = colorOf[service] ?? "#5f6b7a";
		return html`<span class="${className}" style="--c:${color}" title="${name}">${monogram}</span>`;
	}

	// ---- Formatting ----

	/** JSON with keys, strings, numbers and booleans wrapped in spans for coloring. */
	function prettyJson(value) {
		const escaped = escapeHtml(JSON.stringify(value, null, 2) ?? "undefined");
		const TOKEN = /(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi;
		return new SafeHtml(
			escaped.replace(TOKEN, (_match, string, colon, literal, number) => {
				if (string) return colon ? `<span class="k">${string}</span>${colon}` : `<span class="s">${string}</span>`;
				if (literal) return `<span class="b">${literal}</span>`;
				return `<span class="n">${number}</span>`;
			}),
		);
	}

	function plural(count, word, pluralWord = `${word}s`) {
		return `${count.toLocaleString()} ${count === 1 ? word : pluralWord}`;
	}

	function basename(filePath) {
		return String(filePath).split(/[\\/]/).pop();
	}

	/** "just now", "12 min ago", "3 h ago", "4 days ago". */
	function timeAgo(iso) {
		if (!iso) return "";
		const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
		if (seconds < 90) return "just now";
		if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
		if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
		return `${Math.round(seconds / 86400)} days ago`;
	}

	window.cdklens = { vscode, html, raw, tile, serviceName, prettyJson, plural, basename, timeAgo };
})();
