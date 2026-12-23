import { aws_apigateway as apigateway, RemovalPolicy, Stack, type StackProps, aws_s3 as s3 } from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { StageConfig } from "../config";
import { ApiService } from "../constructs/api-service";

export interface CatalogStackProps extends StackProps {
	config: StageConfig;
}

export class CatalogStack extends Stack {
	constructor(scope: Construct, id: string, props: CatalogStackProps) {
		super(scope, id, props);

		const service = new ApiService(this, "Api", { name: "catalog", retainData: props.config.production });

		new s3.Bucket(this, "ProductImages", {
			versioned: true,
			enforceSSL: true,
			blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
			encryption: s3.BucketEncryption.S3_MANAGED,
			removalPolicy: RemovalPolicy.RETAIN,
		});

		const api = new apigateway.LambdaRestApi(this, "PublicApi", {
			handler: service.handler,
			description: "Public product catalog",
			proxy: true,
			deployOptions: { stageName: "v1", throttlingRateLimit: 100, throttlingBurstLimit: 200 },
		});
		api.addUsagePlan("UsagePlan", { name: "catalog-default" });
	}
}
