import {
	Duration,
	Stack,
	type StackProps,
	aws_sns as sns,
	aws_sqs as sqs,
	aws_sns_subscriptions as subs,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { StageConfig } from "../config";
import { ApiService } from "../constructs/api-service";

export interface OrdersStackProps extends StackProps {
	config: StageConfig;
}

export class OrdersStack extends Stack {
	readonly events: sns.Topic;

	constructor(scope: Construct, id: string, props: OrdersStackProps) {
		super(scope, id, props);

		new ApiService(this, "Api", { name: "orders", retainData: props.config.production });

		this.events = new sns.Topic(this, "OrderEvents", {
			displayName: "Order lifecycle events",
			fifo: false,
		});

		const fulfillment = new sqs.Queue(this, "FulfillmentQueue", {
			visibilityTimeout: Duration.seconds(60),
			receiveMessageWaitTime: Duration.seconds(20),
		});
		this.events.addSubscription(new subs.SqsSubscription(fulfillment));
	}
}
