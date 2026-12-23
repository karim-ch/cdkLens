import { Stage, type StageProps } from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { StageConfig } from "./config";
import { CatalogStack } from "./stacks/catalog-stack";
import { OrdersStack } from "./stacks/orders-stack";
import { PaymentsStack } from "./stacks/payments-stack";

export interface ShopStageProps extends StageProps {
	config: StageConfig;
}

/** One full copy of the shop: orders, catalog and payments. */
export class ShopStage extends Stage {
	constructor(scope: Construct, id: string, props: ShopStageProps) {
		super(scope, id, props);
		const { config } = props;

		const orders = new OrdersStack(this, "Orders", { config });
		new CatalogStack(this, "Catalog", { config });
		new PaymentsStack(this, "Payments", { config, orderEvents: orders.events });
	}
}
