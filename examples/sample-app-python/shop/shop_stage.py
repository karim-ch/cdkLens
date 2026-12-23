from aws_cdk import Stage
from constructs import Construct

from .config import StageConfig
from .stacks.catalog_stack import CatalogStack
from .stacks.orders_stack import OrdersStack


class ShopStage(Stage):
    """One full copy of the shop: orders and catalog."""

    def __init__(self, scope: Construct, id: str, *, config: StageConfig, **kwargs):
        super().__init__(scope, id, **kwargs)

        OrdersStack(self, "Orders", config=config)
        CatalogStack(self, "Catalog", config=config)
