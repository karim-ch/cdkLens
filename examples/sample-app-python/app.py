import aws_cdk as cdk

from shop.config import STAGES
from shop.shop_stage import ShopStage

app = cdk.App()

# Environment-agnostic on purpose: synthesizes offline, no AWS account needed.
for name, config in STAGES.items():
    ShopStage(app, name, config=config)

app.synth()
