import { Stack, App, CfnParameter, Duration, Lazy, Token, aws_ec2 as ec2, aws_ecr as ecr, aws_iam as iam, assertions } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { DockerImageName, ECRDeployment } from '../src';

// Yes, it's a lie. It's also the truth.
const CUSTOM_RESOURCE_TYPE = 'Custom::CDKECRDeployment';

let app: App;
let stack: Stack;

const src = new DockerImageName('javacs3/javacs3:latest', 'dockerhub');
let dest: DockerImageName;
beforeEach(() => {
  app = new App();
  stack = new Stack(app, 'Stack');

  const repo = new ecr.Repository(stack, 'Repo', {
    repositoryName: 'repo',
  });
  dest = new DockerImageName(`${repo.repositoryUri}:copied`);

  // Otherwise we do a Docker build :x
  process.env.FORCE_PREBUILT_LAMBDA = 'true';
});

test('ImageArch is missing from custom resource if argument not specified', () => {
  // WHEN
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ImageArch: assertions.Match.absent(),
  });
});

test('ImageArch is in custom resource properties if specified', () => {
  // WHEN
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
    imageArch: ['banana'],
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ImageArch: 'banana',
  });
});

test('Cannot specify more or fewer than 1 elements in imageArch', () => {
  // WHEN
  expect(() => new ECRDeployment(stack, 'ECR', {
    src,
    dest,
    imageArch: ['banana', 'pear'],
  })).toThrow(/imageArch must contain exactly 1 element/);
});

test('ServiceTimeout defaults to 17 minutes if argument not specified', () => {
  // WHEN
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ServiceTimeout: '1020',
  });
});

test('ServiceTimeout does not emit a custom resource property conflict warning', () => {
  // WHEN
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
  });

  // THEN
  assertions.Annotations.fromStack(stack).hasNoWarning('*', assertions.Match.stringLikeRegexp('will be overwritten'));
});

test('ServiceTimeout is in custom resource properties if specified', () => {
  // WHEN
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
    serviceTimeout: Duration.minutes(30),
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ServiceTimeout: '1800',
  });
});

test('ServiceTimeout passes an unresolved number parameter through to the template', () => {
  // WHEN
  const timeout = new CfnParameter(stack, 'Timeout', { type: 'Number' });
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
    serviceTimeout: Duration.seconds(timeout.valueAsNumber),
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ServiceTimeout: { Ref: 'Timeout' },
  });
});

test('ServiceTimeout skips range validation for an unresolved string parameter', () => {
  // WHEN
  // The deploy-time value is arbitrary (here not even a number), so it cannot be validated at synth time.
  const timeout = new CfnParameter(stack, 'Timeout', { type: 'String', default: 'not-a-number' });
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
    serviceTimeout: Duration.seconds(Token.asNumber(timeout.valueAsString)),
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ServiceTimeout: { Ref: 'Timeout' },
  });
});

test('ServiceTimeout resolves a lazy value at synth time', () => {
  // WHEN
  new ECRDeployment(stack, 'ECR', {
    src,
    dest,
    serviceTimeout: Duration.seconds(Lazy.number({ produce: () => 600 })),
  });

  // THEN
  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties(CUSTOM_RESOURCE_TYPE, {
    ServiceTimeout: '600',
  });
});

test('Cannot specify serviceTimeout outside 1 second to 1 hour', () => {
  expect(() => new ECRDeployment(stack, 'TooLong', {
    src,
    dest,
    serviceTimeout: Duration.minutes(61),
  })).toThrow(/serviceTimeout must be between 1 second and 1 hour, got 3660 seconds/);

  expect(() => new ECRDeployment(stack, 'TooShort', {
    src,
    dest,
    serviceTimeout: Duration.seconds(0),
  })).toThrow(/serviceTimeout must be between 1 second and 1 hour, got 0 seconds/);
});

test('public ECR dest auto-attaches ecr-public and sts permissions', () => {
  new ECRDeployment(stack, 'ECR', {
    src,
    dest: new DockerImageName('public.ecr.aws/myalias/myrepo:latest'),
  });

  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: {
      Statement: assertions.Match.arrayWith([
        assertions.Match.objectLike({
          Action: ['ecr-public:GetAuthorizationToken', 'sts:GetServiceBearerToken'],
          Effect: 'Allow',
          Resource: '*',
        }),
      ]),
    },
  });
});

test('public ECR permissions are scoped to repository ARN', () => {
  new ECRDeployment(stack, 'ECR', {
    src,
    dest: new DockerImageName('public.ecr.aws/myalias/myrepo:latest'),
  });

  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: {
      Statement: assertions.Match.arrayWith([
        assertions.Match.objectLike({
          Action: [
            'ecr-public:BatchCheckLayerAvailability',
            'ecr-public:InitiateLayerUpload',
            'ecr-public:UploadLayerPart',
            'ecr-public:CompleteLayerUpload',
            'ecr-public:PutImage',
          ],
          Effect: 'Allow',
          Resource: {
            'Fn::Join': [
              '',
              assertions.Match.arrayWith([
                assertions.Match.stringLikeRegexp('.*ecr-public.*'),
                assertions.Match.stringLikeRegexp('.*repository.*'),
              ]),
            ],
          },
        }),
      ]),
    },
  });
});

test('private ECR dest does NOT get ecr-public permissions', () => {
  new ECRDeployment(stack, 'ECR', { src, dest });

  const policyJson = JSON.stringify(assertions.Template.fromStack(stack).toJSON());
  expect(policyJson).not.toContain('ecr-public:GetAuthorizationToken');
  expect(policyJson).not.toContain('sts:GetServiceBearerToken');
});

test('non-ECR dest does NOT get ecr-public permissions', () => {
  new ECRDeployment(stack, 'ECR', {
    src,
    dest: new DockerImageName('ghcr.io/owner/repo:latest'),
  });

  const policyJson = JSON.stringify(assertions.Template.fromStack(stack).toJSON());
  expect(policyJson).not.toContain('ecr-public:GetAuthorizationToken');
  expect(policyJson).not.toContain('sts:GetServiceBearerToken');
});

test('public ECR source with private ECR dest gets read-auth permissions only', () => {
  new ECRDeployment(stack, 'ECR', {
    src: new DockerImageName('public.ecr.aws/nginx/nginx:latest'),
    dest,
  });

  const template = assertions.Template.fromStack(stack);
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: {
      Statement: assertions.Match.arrayWith([
        assertions.Match.objectLike({
          Action: ['ecr-public:GetAuthorizationToken', 'sts:GetServiceBearerToken'],
          Effect: 'Allow',
          Resource: '*',
        }),
      ]),
    },
  });

  const policyJson = JSON.stringify(template.toJSON());
  expect(policyJson).not.toContain('ecr-public:PutImage');
  expect(policyJson).not.toContain('ecr-public:InitiateLayerUpload');
});

test('deployments with different roles get their own handler', () => {
  const roleA = new iam.Role(stack, 'RoleA', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
  const roleB = iam.Role.fromRoleArn(stack, 'RoleB', 'arn:aws:iam::123456789012:role/b');

  new ECRDeployment(stack, 'ECR1', { src, dest, role: roleA });
  new ECRDeployment(stack, 'ECR2', { src, dest, role: roleB });

  const template = assertions.Template.fromStack(stack);
  template.resourceCountIs('AWS::Lambda::Function', 2);
  template.hasResourceProperties('AWS::Lambda::Function', {
    Role: { 'Fn::GetAtt': [stack.getLogicalId(roleA.node.defaultChild as iam.CfnRole), 'Arn'] },
  });
  template.hasResourceProperties('AWS::Lambda::Function', {
    Role: 'arn:aws:iam::123456789012:role/b',
  });
  template.resourceCountIs('AWS::IAM::Policy', 2);
  template.hasResourceProperties('AWS::IAM::Policy', {
    Roles: [{ Ref: stack.getLogicalId(roleA.node.defaultChild as iam.CfnRole) }],
  });
  template.hasResourceProperties('AWS::IAM::Policy', {
    Roles: ['b'],
  });
});

test('deployments with roles whose paths differ only by a Default scope get their own handler', () => {
  // Stack/Roles/Role and Stack/Roles/Default/Role have the same node.addr.
  // mutable: false keeps the two imported roles from adding Policy children with clashing logical ids.
  const roles = new Construct(stack, 'Roles');
  const roleA = iam.Role.fromRoleArn(roles, 'Role', 'arn:aws:iam::123456789012:role/a', { mutable: false });
  const roleB = iam.Role.fromRoleArn(new Construct(roles, 'Default'), 'Role', 'arn:aws:iam::123456789012:role/b', { mutable: false });

  new ECRDeployment(stack, 'ECR1', { src, dest, role: roleA });
  new ECRDeployment(stack, 'ECR2', { src, dest, role: roleB });

  const template = assertions.Template.fromStack(stack);
  template.resourceCountIs('AWS::Lambda::Function', 2);
  template.hasResourceProperties('AWS::Lambda::Function', { Role: 'arn:aws:iam::123456789012:role/a' });
  template.hasResourceProperties('AWS::Lambda::Function', { Role: 'arn:aws:iam::123456789012:role/b' });
});

test('deployments with the same role or no role share a handler', () => {
  const role = new iam.Role(stack, 'Role', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });

  new ECRDeployment(stack, 'ECR1', { src, dest, role });
  new ECRDeployment(stack, 'ECR2', { src, dest, role });
  new ECRDeployment(stack, 'ECR3', { src, dest });
  new ECRDeployment(stack, 'ECR4', { src, dest });

  assertions.Template.fromStack(stack).resourceCountIs('AWS::Lambda::Function', 2);
});

test('deployments in different vpcs or with different security groups get their own handler', () => {
  const vpcA = new ec2.Vpc(stack, 'VpcA');
  const vpcB = new ec2.Vpc(stack, 'VpcB');
  const sg1 = new ec2.SecurityGroup(stack, 'Sg1', { vpc: vpcA });

  new ECRDeployment(stack, 'ECR1', { src, dest, vpc: vpcA });
  new ECRDeployment(stack, 'ECR2', { src, dest, vpc: vpcB });
  new ECRDeployment(stack, 'ECR3', { src, dest, vpc: vpcA, securityGroups: [sg1] });

  const template = assertions.Template.fromStack(stack);
  template.resourceCountIs('AWS::Lambda::Function', 3);
  template.hasResourceProperties('AWS::Lambda::Function', {
    VpcConfig: { SubnetIds: assertions.Match.arrayWith([{ Ref: stack.getLogicalId(vpcB.privateSubnets[0].node.defaultChild as ec2.CfnSubnet) }]) },
  });
  template.hasResourceProperties('AWS::Lambda::Function', {
    VpcConfig: { SecurityGroupIds: [{ 'Fn::GetAtt': [stack.getLogicalId(sg1.node.defaultChild as ec2.CfnSecurityGroup), 'GroupId'] }] },
  });
});

test('deployments with the same vpc and security groups share a handler', () => {
  const vpc = new ec2.Vpc(stack, 'Vpc');
  const sg1 = new ec2.SecurityGroup(stack, 'Sg1', { vpc });
  const sg2 = new ec2.SecurityGroup(stack, 'Sg2', { vpc });

  new ECRDeployment(stack, 'ECR1', { src, dest, vpc, securityGroups: [sg1, sg2] });
  new ECRDeployment(stack, 'ECR2', { src, dest, vpc, securityGroups: [sg2, sg1] });
  new ECRDeployment(stack, 'ECR3', { src, dest });

  assertions.Template.fromStack(stack).resourceCountIs('AWS::Lambda::Function', 2);
});

test('custom resource id changes with the handler configuration', () => {
  // CloudFormation cannot modify the service token of an existing custom
  // resource, so adding a custom role (or changing memory/vpc) must replace
  // the custom resource: its logical id has to change with the handler.
  const customResourceId = (makeProps: (stack: Stack) => object) => {
    const localApp = new App();
    const localStack = new Stack(localApp, 'Stack');
    new ECRDeployment(localStack, 'ECR', {
      src,
      dest: new DockerImageName('123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:copied'),
      ...makeProps(localStack),
    });
    const resources = assertions.Template.fromStack(localStack).toJSON().Resources;
    return Object.keys(resources).find(id => resources[id].Type === CUSTOM_RESOURCE_TYPE);
  };
  const withRole = (localStack: Stack) => ({
    role: new iam.Role(localStack, 'Role', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }),
  });

  const defaultId = customResourceId(() => ({}));
  expect(customResourceId(() => ({ memoryLimit: 512 }))).toEqual(defaultId);
  expect(customResourceId(() => ({ memoryLimit: 1024 }))).not.toEqual(defaultId);
  expect(customResourceId(withRole)).not.toEqual(defaultId);
  expect(customResourceId(withRole)).toEqual(customResourceId(withRole));
});
