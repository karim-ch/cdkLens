import { App } from "aws-cdk-lib";
import { STAGES } from "../lib/config";
import { ShopStage } from "../lib/shop-stage";

const app = new App();

// Environment-agnostic on purpose: synthesizes offline, no AWS account needed.
for (const [name, config] of Object.entries(STAGES)) {
	new ShopStage(app, name, { config });
}
