import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";

const config = new pulumi.Config();
const domain = config.require("domain");
const amiId = config.require("amiId");
const secondaryAvailabilityZone = config.require("secondaryAvailabilityZone");
const enableHttps = config.getBoolean("enableHttps") ?? false;
const databaseInstanceName = config.get("databaseIdentifier") ?? `tractor-arena-${pulumi.getStack()}`;

if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(domain)) {
  throw new Error("Set tractor-arena:domain to a lowercase DNS hostname");
}

const tags = {
  Project: "tractor-arena",
  Environment: pulumi.getStack(),
  ManagedBy: "pulumi",
};

const vpc = new aws.ec2.Vpc("arena-vpc", {
  cidrBlock: "10.64.0.0/16",
  enableDnsSupport: true,
  enableDnsHostnames: true,
  tags,
});

const gateway = new aws.ec2.InternetGateway("arena-internet", {
  vpcId: vpc.id,
  tags,
});

const subnet = new aws.ec2.Subnet("arena-public", {
  vpcId: vpc.id,
  cidrBlock: "10.64.0.0/24",
  tags,
});

const secondarySubnet = new aws.ec2.Subnet("arena-public-secondary", {
  vpcId: vpc.id,
  cidrBlock: "10.64.1.0/24",
  availabilityZone: secondaryAvailabilityZone,
  tags,
});

const publicRoutes = new aws.ec2.RouteTable("arena-public-routes", {
  vpcId: vpc.id,
  routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: gateway.id }],
  tags,
});

const subnetRoutes = new aws.ec2.RouteTableAssociation("arena-public-association", {
  subnetId: subnet.id,
  routeTableId: publicRoutes.id,
});

const secondarySubnetRoutes = new aws.ec2.RouteTableAssociation("arena-public-secondary-association", {
  subnetId: secondarySubnet.id,
  routeTableId: publicRoutes.id,
});

const ingress = new aws.ec2.SecurityGroup("arena-ingress", {
  vpcId: vpc.id,
  description: "Public Tractor Arena load balancer",
  ingress: [80, 443].map((port) => ({
    fromPort: port,
    toPort: port,
    protocol: "tcp",
    cidrBlocks: ["0.0.0.0/0"],
  })),
  egress: [{ fromPort: 80, toPort: 80, protocol: "tcp", cidrBlocks: [vpc.cidrBlock] }],
  tags,
});

const databaseSubnets = [
  { name: "arena-data-primary", cidrBlock: "10.64.2.0/24", availabilityZone: subnet.availabilityZone },
  { name: "arena-data-secondary", cidrBlock: "10.64.3.0/24", availabilityZone: secondarySubnet.availabilityZone },
].map(({ name, cidrBlock, availabilityZone }) => new aws.ec2.Subnet(name, {
  vpcId: vpc.id,
  cidrBlock,
  availabilityZone,
  tags,
}));

const web = new aws.ec2.SecurityGroup("arena-web", {
  vpcId: vpc.id,
  description: "HTTP from the Tractor Arena load balancer",
  ingress: [{ fromPort: 80, toPort: 80, protocol: "tcp", securityGroups: [ingress.id] }],
  egress: [
    { fromPort: 443, toPort: 443, protocol: "tcp", cidrBlocks: ["0.0.0.0/0"] },
    { fromPort: 5432, toPort: 5432, protocol: "tcp", cidrBlocks: databaseSubnets.map((subnet) => subnet.cidrBlock) },
  ],
  tags,
});

const databaseSubnetGroup = new aws.rds.SubnetGroup("arena-data", {
  subnetIds: databaseSubnets.map((subnet) => subnet.id),
  tags,
});

const databaseAccess = new aws.ec2.SecurityGroup("arena-database", {
  vpcId: vpc.id,
  description: "PostgreSQL from Tractor Arena hosts",
  ingress: [{ fromPort: 5432, toPort: 5432, protocol: "tcp", securityGroups: [web.id] }],
  tags,
});

const databaseParameters = new aws.rds.ParameterGroup("arena-postgres17", {
  family: "postgres17",
  parameters: [
    { name: "rds.force_ssl", value: "1" },
    { name: "ssl_min_protocol_version", value: "TLSv1.2" },
    { name: "log_lock_waits", value: "1" },
    { name: "deadlock_timeout", value: "1000" },
    { name: "log_min_duration_statement", value: "1000" },
    { name: "log_parameter_max_length", value: "0" },
    { name: "log_parameter_max_length_on_error", value: "0" },
  ],
  tags,
});

const databaseLogs = new aws.cloudwatch.LogGroup("arena-postgres", {
  name: `/aws/rds/instance/${databaseInstanceName}/postgresql`,
  retentionInDays: 14,
  tags,
});

const database = new aws.rds.Instance("arena-database", {
  identifier: databaseInstanceName,
  engine: "postgres",
  engineVersion: "17",
  instanceClass: "db.t4g.micro",
  dbName: "tractor_arena",
  username: "arena_admin",
  manageMasterUserPassword: true,
  dbSubnetGroupName: databaseSubnetGroup.name,
  vpcSecurityGroupIds: [databaseAccess.id],
  parameterGroupName: databaseParameters.name,
  publiclyAccessible: false,
  multiAz: false,
  allocatedStorage: 20,
  maxAllocatedStorage: 100,
  storageType: "gp3",
  storageEncrypted: true,
  backupRetentionPeriod: 7,
  backupWindow: "10:00-10:30",
  maintenanceWindow: "tue:11:00-tue:11:30",
  autoMinorVersionUpgrade: true,
  databaseInsightsMode: "standard",
  performanceInsightsEnabled: true,
  performanceInsightsRetentionPeriod: 7,
  enabledCloudwatchLogsExports: ["postgresql"],
  copyTagsToSnapshot: true,
  deletionProtection: true,
  skipFinalSnapshot: false,
  finalSnapshotIdentifier: `tractor-arena-${pulumi.getStack()}-final`,
  tags,
}, { dependsOn: [databaseLogs] });

const databaseMetricNamespace = `TractorArena/${pulumi.getStack()}/PostgreSQL`;
const deadlocks = new aws.cloudwatch.LogMetricFilter("arena-postgres-deadlocks", {
  logGroupName: databaseLogs.name,
  pattern: '"deadlock detected"',
  metricTransformation: {
    namespace: databaseMetricNamespace,
    name: "Deadlocks",
    value: "1",
    unit: "Count",
  },
});

new aws.cloudwatch.MetricAlarm("arena-postgres-deadlocks", {
  alarmDescription: "PostgreSQL reported a deadlock. Inspect the arena database log.",
  namespace: databaseMetricNamespace,
  metricName: deadlocks.metricTransformation.name,
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  threshold: 1,
  treatMissingData: "notBreaching",
  tags,
});

new aws.cloudwatch.MetricAlarm("arena-postgres-free-storage", {
  alarmDescription: "The arena database has less than 5 GiB of free storage.",
  namespace: "AWS/RDS",
  metricName: "FreeStorageSpace",
  dimensions: { DBInstanceIdentifier: database.identifier },
  statistic: "Minimum",
  period: 300,
  evaluationPeriods: 2,
  comparisonOperator: "LessThanThreshold",
  threshold: 5 * 1024 ** 3,
  treatMissingData: "missing",
  tags,
});

const databaseAppSecret = new aws.secretsmanager.Secret("arena-database-app", {
  description: "Tractor Arena application PostgreSQL credentials",
  recoveryWindowInDays: 30,
  tags,
});

const role = new aws.iam.Role("arena-host", {
  assumeRolePolicy: JSON.stringify({
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Principal: { Service: "ec2.amazonaws.com" },
      Action: "sts:AssumeRole",
    }],
  }),
  tags,
});

const ssmAccess = new aws.iam.RolePolicyAttachment("arena-ssm", {
  role: role.name,
  policyArn: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
});

new aws.iam.RolePolicy("arena-app-database-secret", {
  role: role.id,
  policy: databaseAppSecret.arn.apply((secretArn) => JSON.stringify({
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: secretArn }],
  })),
});

const inferenceRole = new aws.iam.Role("arena-hosted-inference", {
  assumeRolePolicy: role.arn.apply(hostArn => JSON.stringify({
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Principal: { AWS: hostArn }, Action: "sts:AssumeRole" }],
  })),
  tags,
});
new aws.iam.RolePolicy("arena-assume-hosted-inference", {
  role: role.name,
  policy: inferenceRole.arn.apply(inferenceArn => JSON.stringify({
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Resource: inferenceArn }],
  })),
});

const bedrockModels = ["openai.gpt-6-luna", "openai.gpt-6.2-sol", "anthropic.claude-sonnet-5-5", "anthropic.claude-opus-5-5"];
const bedrockRegion = new pulumi.Config("aws").require("region");
const bedrockDestinations = ["us-east-1", "us-east-2", "us-west-2"];
new aws.iam.RolePolicy("arena-invoke-hosted-models", {
  role: inferenceRole.name,
  policy: aws.getCallerIdentityOutput().accountId.apply(account => {
    const profileArn = (model: string) => `arn:aws:bedrock:${bedrockRegion}:${account}:inference-profile/us.${model}`;
    return JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        { Effect: "Allow", Action: "bedrock:InvokeModel", Resource: bedrockModels.map(profileArn) },
        ...bedrockModels.map(model => ({
          Effect: "Allow",
          Action: "bedrock:InvokeModel",
          Resource: bedrockDestinations.map(region => `arn:aws:bedrock:${region}::foundation-model/${model}`),
          Condition: { StringEquals: { "bedrock:InferenceProfileArn": profileArn(model) } },
        })),
      ],
    });
  }),
});

export const hostedInferenceRoleArn = inferenceRole.arn;

const profile = new aws.iam.InstanceProfile("arena-host-profile", {
  role: role.name,
  tags,
});

const caddyfile = readFileSync(join(__dirname, "Caddyfile"), "utf8").trimEnd();
const bootstrap = readFileSync(join(__dirname, "bootstrap.sh"), "utf8")
  .replace("__CADDYFILE__", () => caddyfile);

const host = new aws.ec2.Instance("arena-host", {
  ami: amiId,
  instanceType: "t4g.small",
  subnetId: subnet.id,
  associatePublicIpAddress: true,
  vpcSecurityGroupIds: [web.id],
  iamInstanceProfile: profile.name,
  userData: bootstrap,
  userDataReplaceOnChange: true,
  metadataOptions: { httpTokens: "required", httpPutResponseHopLimit: 1 },
  rootBlockDevice: { volumeType: "gp3", volumeSize: 12, encrypted: true },
  creditSpecification: { cpuCredits: "standard" },
  tags: { ...tags, Name: "tractor-arena" },
  volumeTags: tags,
}, { dependsOn: [subnetRoutes, ssmAccess] });

const address = new aws.ec2.Eip("arena-ip", { domain: "vpc", tags });

new aws.ec2.EipAssociation("arena-ip-association", {
  allocationId: address.id,
  instanceId: host.id,
});

const redisVolume = new aws.ebs.Volume("arena-redis-journal", {
  availabilityZone: subnet.availabilityZone,
  encrypted: true,
  type: "gp3",
  size: 5,
  tags: { ...tags, Name: "tractor-arena-redis-journal" },
}, { protect: true });

const redisVolumeAttachment = new aws.ec2.VolumeAttachment("arena-redis-journal", {
  deviceName: "/dev/sdf",
  instanceId: host.id,
  volumeId: redisVolume.id,
});

const redisSetupScript = readFileSync(join(__dirname, "bootstrap-redis.sh"), "utf8");
const redisSetup = new aws.ssm.Document("arena-redis", {
  documentType: "Command",
  documentFormat: "JSON",
  content: redisVolume.id.apply((volumeId) => JSON.stringify({
    schemaVersion: "2.2",
    description: "Install Tractor Arena Redis on its encrypted EBS volume",
    mainSteps: [{
      name: "installRedis",
      action: "aws:runShellScript",
      inputs: {
        timeoutSeconds: "300",
        runCommand: [redisSetupScript.replace("__REDIS_VOLUME_ID__", () => volumeId)],
      },
    }],
  })),
  tags,
});

new aws.ssm.Association("arena-redis", {
  name: redisSetup.name,
  documentVersion: redisSetup.latestVersion,
  targets: [{ key: "InstanceIds", values: [host.id] }],
  waitForSuccessTimeoutSeconds: 600,
}, { dependsOn: [redisVolumeAttachment] });

const loadBalancer = new aws.lb.LoadBalancer("arena-ingress", {
  internal: false,
  loadBalancerType: "application",
  securityGroups: [ingress.id],
  subnets: [subnet.id, secondarySubnet.id],
  dropInvalidHeaderFields: true,
  tags,
}, { dependsOn: [subnetRoutes, secondarySubnetRoutes], protect: true });

const origin = new aws.lb.TargetGroup("arena-ec2-origin", {
  vpcId: vpc.id,
  targetType: "instance",
  port: 80,
  protocol: "HTTP",
  healthCheck: { path: "/healthz", matcher: "200", interval: 10, healthyThreshold: 2 },
  tags,
});

new aws.lb.TargetGroupAttachment("arena-ec2-origin", {
  targetGroupArn: origin.arn,
  targetId: host.id,
});

const certificate = new aws.acm.Certificate("arena-tls", {
  domainName: domain,
  validationMethod: "DNS",
  tags,
});

const validationRecords = certificate.domainValidationOptions.apply((options) =>
  options.map((option) => ({
    name: option.resourceRecordName,
    type: option.resourceRecordType,
    value: option.resourceRecordValue,
  })),
);

const forward = { type: "forward", targetGroupArn: origin.arn };
let httpsListener: aws.lb.Listener | undefined;

if (enableHttps) {
  const issued = new aws.acm.CertificateValidation("arena-tls-validation", {
    certificateArn: certificate.arn,
    validationRecordFqdns: validationRecords.apply((records) => records.map((record) => record.name)),
  }, { customTimeouts: { create: "10m" } });

  httpsListener = new aws.lb.Listener("arena-https", {
    loadBalancerArn: loadBalancer.arn,
    port: 443,
    protocol: "HTTPS",
    certificateArn: issued.certificateArn,
    sslPolicy: "ELBSecurityPolicy-TLS13-1-2-2021-06",
    routingHttpResponseStrictTransportSecurityHeaderValue: "max-age=31536000",
    defaultActions: [forward],
    tags,
  });
}

new aws.lb.Listener("arena-http", {
  loadBalancerArn: loadBalancer.arn,
  port: 80,
  protocol: "HTTP",
  defaultActions: httpsListener ? [{
    type: "redirect",
    redirect: { protocol: "HTTPS", port: "443", statusCode: "HTTP_301" },
  }] : [forward],
  tags,
}, { dependsOn: httpsListener ? [httpsListener] : [] });

export const loadBalancerHostname = loadBalancer.dnsName;
export const targetGroupArn = origin.arn;
export const certificateArn = certificate.arn;
export const certificateValidationRecords = validationRecords;
export const instanceId = host.id;
export const databaseIdentifier = database.identifier;
export const databaseHost = database.address;
export const databaseName = database.dbName;
export const databasePort = database.port;
export const databaseAppSecretArn = databaseAppSecret.arn;
export const hostname = domain;
export const url = `https://${domain}`;
