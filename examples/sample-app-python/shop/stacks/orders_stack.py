from aws_cdk import Duration, Stack
from aws_cdk import aws_sns as sns
from aws_cdk import aws_sns_subscriptions as subs
from aws_cdk import aws_sqs as sqs
from constructs import Construct

from ..config import StageConfig
from ..constructs.api_service import ApiService


class OrdersStack(Stack):
    def __init__(self, scope: Construct, id: str, *, config: StageConfig, **kwargs):
        super().__init__(scope, id, **kwargs)

        ApiService(self, "Api", name="orders", retain_data=config.production)

        self.events = sns.Topic(self, "OrderEvents", display_name="Order lifecycle events")

        fulfillment = sqs.Queue(
            self,
            "FulfillmentQueue",
            visibility_timeout=Duration.seconds(60),
            receive_message_wait_time=Duration.seconds(20),
        )
        self.events.add_subscription(subs.SqsSubscription(fulfillment))
