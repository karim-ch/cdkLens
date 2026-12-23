import {
	Stack,
	type StackProps,
	aws_secretsmanager as secretsmanager,
	type aws_sns as sns,
	aws_sns_subscriptions as subs,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { StageConfig } from "../config";
import { ApiService } from "../constructs/api-service";

export interface PaymentsStackProps extends StackProps {
	config: StageConfig;
	orderEvents: sns.ITopic;
}

export class PaymentsStack extends Stack {
	constructor(scope: Construct, id: string, props: PaymentsStackProps) {
		super(scope, id, props);

		const service = new ApiService(this, "Api", { name: "payments", retainData: true });

		const providerKey = new secretsmanager.Secret(this, "ProviderApiKey", {
			description: "API key for the payment provider",
			generateSecretString: { passwordLength: 48, excludePunctuation: true },
		});
		providerKey.grantRead(service.handler);

		props.orderEvents.addSubscription(new subs.LambdaSubscription(service.handler));
	}
}
