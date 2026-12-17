// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import * as crypto from 'crypto';
import * as path from 'path';
import { aws_ec2 as ec2, aws_iam as iam, aws_lambda as lambda, Arn, Aws, CfnResource, Duration, CustomResource, Stack, Token, Tokenization } from 'aws-cdk-lib';
import { PolicyStatement, AddToPrincipalPolicyResult } from 'aws-cdk-lib/aws-iam';
import { RuntimeFamily } from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

export interface ECRDeploymentProps {
  /**
   * The source of the docker image.
   */
  readonly src: IImageName;

  /**
   * The destination of the docker image.
   */
  readonly dest: IImageName;

  /**
   * The image architecture to be copied.
   *
   * The 'amd64' architecture will be copied by default. Specify the
   * architecture or architectures to copy here.
   *
   * It is currently not possible to copy more than one architecture
   * at a time: the array you specify must contain exactly one string.
   *
   * @default ['amd64']
   */
  readonly imageArch?: string[];

  /**
   * Whether to copy a source docker image index (multi-arch manifest) to the destination.
   *
   * When true, copies the image index and all underlying architecture-specific
   * images in a single operation.
   *
   * @default False
   */
  readonly copyImageIndex?: boolean;

  /**
   * Tags to apply to individual architecture-specific images when
   * copyImageIndex is true.
   *
   * Can only be specified when copyImageIndex is true. Maps architecture names to
   * their respective tags. This makes individual architectures discoverable
   * by human-readable tags in addition to the image index tag.
   *
   * For example, { 'arm64': 'image-arm64', 'amd64': 'image-amd64' }.
   */
  readonly archImageTags?: { [architecture: string]: string };

  /**
   * Retry configuration to apply to when copying images such as the number of retry attemtps,
   * the base amount of delay (in seconds) between each retry, and the max amount of delay (in seconds)
   * between each retry.
   *
   * For example, { 'numAttempts': 3, 'baseDelay': 1, 'maxDelay': 5 }
   */
  readonly retryConfigs?: { [fields: string]: number };

  /**
   * The maximum time CloudFormation waits for the custom resource to respond
   * before failing the operation.
   *
   * The copy Lambda times out after 15 minutes. If it never responds (for
   * example, it times out or can't reach CloudFormation), CloudFormation would
   * otherwise wait its own default of 1 hour before failing. The default, a
   * little above the Lambda timeout, makes such deployments fail fast.
   *
   * Must be between 1 second and 1 hour.
   *
   * @default Duration.minutes(17)
   */
  readonly serviceTimeout?: Duration;

  /**
   * The amount of memory (in MiB) to allocate to the AWS Lambda function which
   * replicates the files from the CDK bucket to the destination bucket.
   *
   * If you are deploying large files, you will need to increase this number
   * accordingly.
   *
   * @default - 512
   */
  readonly memoryLimit?: number;

  /**
   * Execution role associated with this function
   *
   * @default - A role is automatically created
   */
  readonly role?: iam.IRole;

  /**
   * The VPC network to place the deployment lambda handler in.
   *
   * @default - None
   */
  readonly vpc?: ec2.IVpc;

  /**
   * Where in the VPC to place the deployment lambda handler.
   * Only used if 'vpc' is supplied.
   *
   * @default - the Vpc default strategy if not specified
   */
  readonly vpcSubnets?: ec2.SubnetSelection;

  /**
   * The list of security groups to associate with the Lambda's network interfaces.
   *
   * Only used if 'vpc' is supplied.
   *
   * @default - If the function is placed within a VPC and a security group is
   * not specified, either by this or securityGroup prop, a dedicated security
   * group will be created for this function.
   */
  readonly securityGroups?: ec2.SecurityGroup[];
}

export interface IImageName {
  /**
   *  The uri of the docker image.
   *
   *  The uri spec follows https://github.com/containers/skopeo
   */
  readonly uri: string;

  /**
   * The credentials of the docker image. Format `user:password` or `AWS Secrets Manager secret arn` or `AWS Secrets Manager secret name`.
   *
   * If specifying an AWS Secrets Manager secret, the format of the secret should be either plain text (`user:password`) or
   * JSON (`{"username":"<username>","password":"<password>"}`).
   *
   * For more details on JSON format, see https://docs.aws.amazon.com/AmazonECS/latest/developerguide/private-auth.html
   */
  creds?: string;
}

export class DockerImageName implements IImageName {
  /**
   * @param name - The name of the image, e.g. retrieved from `DockerImageAsset.imageUri`
   * @param creds - The credentials of the docker image. Format `user:password` or `AWS Secrets Manager secret arn` or `AWS Secrets Manager secret name`.
   *     If specifying an AWS Secrets Manager secret, the format of the secret should be either plain text (`user:password`) or
   *     JSON (`{"username":"<username>","password":"<password>"}`).
   *     For more details on JSON format, see https://docs.aws.amazon.com/AmazonECS/latest/developerguide/private-auth.html
   */
  public constructor(private name: string, public creds?: string) { }
  public get uri(): string { return `docker://${this.name}`; }
}

export class S3ArchiveName implements IImageName {
  private name: string;

  /**
   * @param p - the S3 bucket name and path of the archive (a S3 URI without the s3://)
   * @param ref - appended to the end of the name with a `:`, e.g. `:latest`
   * @param creds - The credentials of the docker image. Format `user:password` or `AWS Secrets Manager secret arn` or `AWS Secrets Manager secret name`.
   *     If specifying an AWS Secrets Manager secret, the format of the secret should be either plain text (`user:password`) or
   *     JSON (`{"username":"<username>","password":"<password>"}`).
   *     For more details on JSON format, see https://docs.aws.amazon.com/AmazonECS/latest/developerguide/private-auth.html
   */
  public constructor(p: string, ref?: string, public creds?: string) {
    this.name = p;
    if (ref) {
      this.name += ':' + ref;
    }
  }
  public get uri(): string { return `s3://${this.name}`; }
}

export class ECRDeployment extends Construct {
  private handler: lambda.SingletonFunction;

  constructor(scope: Construct, id: string, props: ECRDeploymentProps) {
    super(scope, id);
    const memoryLimit = props.memoryLimit ?? 512;
    this.handler = new lambda.SingletonFunction(this, 'CustomResourceHandler', {
      uuid: this.renderSingletonUuid(memoryLimit, props.role, props.vpc, props.securityGroups),
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-bin')),
      runtime: new lambda.Runtime('provided.al2023', RuntimeFamily.OTHER), // not using Runtime.PROVIDED_AL2023 to support older CDK versions (< 2.105.0)
      handler: 'bootstrap',
      lambdaPurpose: 'Custom::CDKECRDeployment',
      description: 'Custom resource handler for copying Docker images between docker registries.',
      timeout: Duration.minutes(15),
      role: props.role,
      memorySize: memoryLimit,
      vpc: props.vpc,
      vpcSubnets: props.vpcSubnets,
      securityGroups: props.securityGroups,
    });

    const handlerRole = this.handler.role;
    if (!handlerRole) { throw new Error('lambda.SingletonFunction should have created a Role'); }

    handlerRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ecr:GetAuthorizationToken',
          'ecr:BatchCheckLayerAvailability',
          'ecr:GetDownloadUrlForLayer',
          'ecr:GetRepositoryPolicy',
          'ecr:DescribeRepositories',
          'ecr:ListImages',
          'ecr:DescribeImages',
          'ecr:BatchGetImage',
          'ecr:ListTagsForResource',
          'ecr:DescribeImageScanFindings',
          'ecr:InitiateLayerUpload',
          'ecr:UploadLayerPart',
          'ecr:CompleteLayerUpload',
          'ecr:PutImage',
        ],
        resources: ['*'],
      }));
    handlerRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        's3:GetObject',
      ],
      resources: ['*'],
    }));

    // Auto-attach public ECR permissions when the destination is a public ECR registry.
    // When dest is public ECR, the auth token permissions also cover source-side auth
    // if the source happens to be public ECR too.
    if (props.dest.uri.includes('public.ecr.aws')) {
      handlerRole.addToPrincipalPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ecr-public:GetAuthorizationToken',
          'sts:GetServiceBearerToken',
        ],
        resources: ['*'],
      }));

      handlerRole.addToPrincipalPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ecr-public:BatchCheckLayerAvailability',
          'ecr-public:InitiateLayerUpload',
          'ecr-public:UploadLayerPart',
          'ecr-public:CompleteLayerUpload',
          'ecr-public:PutImage',
        ],
        resources: [
          // Public ECR is only available in the 'aws' partition (not aws-cn or aws-us-gov)
          Arn.format({
            partition: 'aws',
            service: 'ecr-public',
            region: '',
            account: Aws.ACCOUNT_ID,
            resource: 'repository',
            resourceName: '*',
          }, Stack.of(this)),
        ],
      }));
    } else if (props.src.uri.includes('public.ecr.aws')) {
      // When reading from public ECR, the Lambda still authenticates via
      // ecr-public:GetAuthorizationToken. Grant the minimal read-auth permissions.
      handlerRole.addToPrincipalPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ecr-public:GetAuthorizationToken',
          'sts:GetServiceBearerToken',
        ],
        resources: ['*'],
      }));
    }

    if (props.imageArch && props.copyImageIndex) {
      throw new Error('imageArch and copyImageIndex cannot both be set');
    }
    if (!props.copyImageIndex && props.archImageTags) {
      throw new Error('archImageTags can only be specified when copyImageIndex is true');
    }
    if (props.imageArch && props.imageArch.length !== 1) {
      throw new Error(`imageArch must contain exactly 1 element, got ${JSON.stringify(props.imageArch)}`);
    }
    const imageArch = props.imageArch ? props.imageArch[0] : '';
    const serviceTimeout = props.serviceTimeout ?? Duration.minutes(17);
    if (!Token.isUnresolved(serviceTimeout.toSeconds())) {
      const seconds = serviceTimeout.toSeconds();
      if (seconds < 1 || seconds > 3600) {
        throw new Error(`serviceTimeout must be between 1 second and 1 hour, got ${seconds} seconds`);
      }
    }

    // The custom resource id must change whenever the handler does: CloudFormation
    // refuses to modify the service token of an existing custom resource, so a
    // handler change (custom role, vpc, memory limit) has to replace the custom
    // resource instead. Same approach as BucketDeployment in aws-cdk-lib. The
    // default configuration keeps the plain 'CustomResource' id.
    const resource = new CustomResource(this, `CustomResource${this.renderHandlerDiscriminator(
      props.memoryLimit === 512 ? undefined : props.memoryLimit,
      props.role,
      props.vpc,
      props.securityGroups,
    )}`, {
      serviceToken: this.handler.functionArn,
      // This has been copy/pasted and is a pure lie, but changing it is going to change people's infra!! X(
      resourceType: 'Custom::CDKECRDeployment',
      properties: {
        SrcImage: props.src.uri,
        SrcCreds: props.src.creds,
        DestImage: props.dest.uri,
        DestCreds: props.dest.creds,
        ...imageArch ? { ImageArch: imageArch } : {},
        ...props.copyImageIndex ? { CopyImageIndex: props.copyImageIndex } : {},
        ...props.archImageTags ? { ArchImageTags: JSON.stringify(props.archImageTags) } : {},
        ...props.retryConfigs ? { RetryConfigs: JSON.stringify(props.retryConfigs) } : {},
      },
    });
    // Set as an override (not CustomResourceProps.serviceTimeout) to keep supporting older aws-cdk-lib
    // versions. Passing it through `properties` triggers a key-conflict warning on aws-cdk-lib >= 2.180.
    (resource.node.defaultChild as CfnResource).addPropertyOverride('ServiceTimeout', Tokenization.stringifyNumber(serviceTimeout.toSeconds()));
  }

  public addToPrincipalPolicy(statement: PolicyStatement): AddToPrincipalPolicyResult {
    const handlerRole = this.handler.role;
    if (!handlerRole) { throw new Error('lambda.SingletonFunction should have created a Role'); }

    return handlerRole.addToPrincipalPolicy(statement);
  }

  private renderSingletonUuid(memoryLimit?: number, role?: iam.IRole, vpc?: ec2.IVpc, securityGroups?: ec2.ISecurityGroup[]) {
    return 'bd07c930-edb9-4112-a20f-03f096f53666' + this.renderHandlerDiscriminator(memoryLimit, role, vpc, securityGroups);
  }

  /**
   * Suffix identifying one handler configuration. Deployments that differ in
   * memory limit, role or vpc/security groups cannot share a singleton handler,
   * because those are fixed when the handler is created; the same configuration
   * still shares one. Also used in the custom resource id, so the custom
   * resource is replaced (not modified) when its handler changes.
   */
  private renderHandlerDiscriminator(memoryLimit?: number, role?: iam.IRole, vpc?: ec2.IVpc, securityGroups?: ec2.ISecurityGroup[]) {
    let suffix = '';

    if (memoryLimit) {
      if (Token.isUnresolved(memoryLimit)) {
        throw new Error('Can\'t use tokens when specifying "memoryLimit" since we use it to identify the singleton custom resource handler');
      }

      suffix += `-${memoryLimit.toString()}MiB`;
    }

    if (role) {
      suffix += `-${crypto.createHash('sha256').update(role.node.path).digest('hex')}`;
    }

    // the security groups are only used together with a vpc.
    if (vpc) {
      const paths = [vpc.node.path, ...(securityGroups ?? []).map(sg => sg.node.path).sort()];
      suffix += `-${crypto.createHash('sha256').update(paths.join('\n')).digest('hex')}`;
    }

    return suffix;
  }
}
