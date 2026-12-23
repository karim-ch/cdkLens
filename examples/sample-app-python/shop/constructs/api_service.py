from aws_cdk import Duration, RemovalPolicy
from aws_cdk import aws_cloudwatch as cloudwatch
from aws_cdk import aws_dynamodb as dynamodb
from aws_cdk import aws_lambda as lambda_
from aws_cdk import aws_logs as logs
from aws_cdk import aws_sqs as sqs
from constructs import Construct

from ..config import ERROR_ALARM_THRESHOLD, LOG_RETENTION, SERVICE_MEMORY_MB


class ApiService(Construct):
    """A reusable API backend: handler, table, dead-letter queue and an error alarm."""

    def __init__(self, scope: Construct, id: str, *, name: str, retain_data: bool):
        super().__init__(scope, id)

        self.table = dynamodb.Table(
            self,
            "Table",
            partition_key=dynamodb.Attribute(name="pk", type=dynamodb.AttributeType.STRING),
            sort_key=dynamodb.Attribute(name="sk", type=dynamodb.AttributeType.STRING),
            billing_mode=dynamodb.BillingMode.PAY_PER_REQUEST,
            point_in_time_recovery_specification=dynamodb.PointInTimeRecoverySpecification(
                point_in_time_recovery_enabled=True
            ),
            removal_policy=RemovalPolicy.RETAIN if retain_data else RemovalPolicy.DESTROY,
        )

        dead_letters = sqs.Queue(
            self,
            "DeadLetters",
            retention_period=Duration.days(14),
            enforce_ssl=True,
        )

        log_group = logs.LogGroup(
            self,
            "Logs",
            retention=LOG_RETENTION,
            removal_policy=RemovalPolicy.DESTROY,
        )

        self.handler = lambda_.Function(
            self,
            "Handler",
            runtime=lambda_.Runtime.PYTHON_3_12,
            architecture=lambda_.Architecture.ARM_64,
            handler="index.handler",
            code=lambda_.Code.from_inline("def handler(event, context):\n    return {'statusCode': 200}\n"),
            memory_size=SERVICE_MEMORY_MB,
            timeout=Duration.seconds(10),
            dead_letter_queue=dead_letters,
            log_group=log_group,
            environment={"TABLE_NAME": self.table.table_name},
        )
        self.table.grant_read_write_data(self.handler)

        cloudwatch.Alarm(
            self,
            "ErrorAlarm",
            alarm_description=f"{name} API is returning errors",
            metric=self.handler.metric_errors(period=Duration.minutes(5)),
            threshold=ERROR_ALARM_THRESHOLD,
            evaluation_periods=2,
            treat_missing_data=cloudwatch.TreatMissingData.NOT_BREACHING,
        )
