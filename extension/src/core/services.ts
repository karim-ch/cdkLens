// CloudFormation files networking under EC2, but people know it as VPC.
const VPC_RESOURCES = new Set([
	"VPC",
	"Subnet",
	"RouteTable",
	"Route",
	"InternetGateway",
	"NatGateway",
	"EIP",
	"VPCGatewayAttachment",
	"SubnetRouteTableAssociation",
	"SecurityGroup",
	"SecurityGroupIngress",
	"SecurityGroupEgress",
	"NetworkAcl",
	"NetworkAclEntry",
	"SubnetNetworkAclAssociation",
	"VPCEndpoint",
	"FlowLog",
	"PrefixList",
]);

/** "AWS::S3::Bucket" -> "s3". The key used for icons and product names. */
export function serviceOf(cfnType: string | undefined): string | undefined {
	if (!cfnType) return undefined;
	const [, namespace, resource] = cfnType.split("::");
	if (namespace === "EC2" && (VPC_RESOURCES.has(resource) || resource?.startsWith("TransitGateway"))) return "vpc";
	return namespace?.toLowerCase();
}
