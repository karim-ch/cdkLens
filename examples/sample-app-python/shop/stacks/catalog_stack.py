from aws_cdk import RemovalPolicy, Stack
from aws_cdk import aws_dynamodb as dynamodb
from constructs import Construct

from ..config import StageConfig
from ..constructs.api_service import ApiService

COLLECTIONS = ["Products", "Categories", "Brands"]


class CatalogStack(Stack):
    def __init__(self, scope: Construct, id: str, *, config: StageConfig, **kwargs):
        super().__init__(scope, id, **kwargs)

        ApiService(self, "Api", name="catalog", retain_data=config.production)

        # One table per collection, ids built at runtime.
        for collection in COLLECTIONS:
            dynamodb.Table(
                self,
                f"{collection}Table",
                partition_key=dynamodb.Attribute(name="id", type=dynamodb.AttributeType.STRING),
                billing_mode=dynamodb.BillingMode.PAY_PER_REQUEST,
                removal_policy=RemovalPolicy.RETAIN if config.production else RemovalPolicy.DESTROY,
            )
