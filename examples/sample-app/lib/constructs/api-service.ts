import {
	aws_cloudwatch as cloudwatch,
	Duration,
	aws_dynamodb as dynamodb,
	aws_lambda as lambda,
	aws_logs as logs,
	RemovalPolicy,
	aws_sqs as sqs,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import { ERROR_ALARM_THRESHOLD, LOG_RETENTION, SERVICE_MEMORY_MB } from "../config";

export interface ApiServiceProps {
	/** Short service name, used in resource names. */
	name: string;
	/** Keep data when the stack is deleted. */
	retainData: boolean;
}

/** A reusable API backend: handler, table, dead-letter queue and an error alarm. */
export class ApiService extends Construct {
	readonly handler: lambda.Function;
	readonly table: dynamodb.Table;

	constructor(scope: Construct, id: string, props: ApiServiceProps) {
		super(scope, id);

		this.table = new dynamodb.Table(this, "Table", {
			partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
			sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
			billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
			pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
			removalPolicy: props.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
		});

		const deadLetters = new sqs.Queue(this, "DeadLetters", {
			retentionPeriod: Duration.days(14),
			enforceSSL: true,
		});

		const logGroup = new logs.LogGroup(this, "Logs", {
			retention: LOG_RETENTION,
			removalPolicy: RemovalPolicy.DESTROY,
		});

		this.handler = new lambda.Function(this, "Handler", {
			runtime: lambda.Runtime.NODEJS_20_X,
			architecture: lambda.Architecture.ARM_64,
			handler: "index.handler",
			code: lambda.Code.fromInline("exports.handler = async () => ({ statusCode: 200, body: 'ok' });"),
			memorySize: SERVICE_MEMORY_MB,
			timeout: Duration.seconds(10),
			deadLetterQueue: deadLetters,
			logGroup,
			environment: { TABLE_NAME: this.table.tableName },
		});
		this.table.grantReadWriteData(this.handler);

		new cloudwatch.Alarm(this, "ErrorAlarm", {
			alarmDescription: `${props.name} API is returning errors`,
			metric: this.handler.metricErrors({ period: Duration.minutes(5) }),
			threshold: ERROR_ALARM_THRESHOLD,
			evaluationPeriods: 2,
			treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
		});
	}
}
