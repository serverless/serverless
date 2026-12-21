# Specification: AWS API Gateway per-route throttling

**Status:** Implemented; not yet release-ready. The REST mechanism in section 7
was checked manually on a real project: adding and removing throttles on
several APIs behaved as expected. The automated live release gates in section
10 have not been run. Throttling catch-all routes is currently rejected.

Section 10 is the testable acceptance contract. Each requirement has a stable
ID and a proposed test with an observable result; other sections provide context
and proposed implementation details. Only some of those tests have been
implemented. The original REST mapping failed on an existing stage, as
described in section 7.

## 1. Problem

Serverless Framework users can configure REST API usage plans, but cannot declare
a native, stage-level throttle on an individual REST API method or HTTP API
route using the corresponding function event. Workarounds require users to
understand and manage API Gateway stage settings themselves.

REST usage-plan throttling is a different control: it is associated with API
keys and usage plans. It does not replace a route-level stage throttle shared by
callers.

## 2. Goals and non-goals

### Goals

- Provide the same `throttle` configuration shape on AWS `http` and `httpApi`
  function events.
- Set a rate and burst target for each configured route on the stage owned by
  the service.
- Support services containing REST events, HTTP API events, or both.
- Apply, update, and remove settings through a full deployment, including a
  deployment from a packaged artifact.
- Leave unconfigured services and unrelated stage settings unchanged.
- Validate invalid or unsupported input before deployment and surface failures.

### Non-goals

- Per-user, per-IP, or per-API-key rate limits; quotas; billing controls; or
  guaranteed request ceilings.
- New global stage throttle configuration or changes to existing usage plans.
- Throttling for WebSocket APIs, Lambda function URLs, ALB events, or other
  event types.
- Managing stages owned by another stack or service in the initial release.
- Changing request routing, authorization, CORS responses, or 429 responses.
- Applying configuration changes with `deploy function`.

## 3. User-facing contract

```yaml
service: orders

provider:
  name: aws
  runtime: nodejs24.x

functions:
  createRestOrder:
    handler: handler.create
    events:
      - http:
          path: orders
          method: post
          throttle:
            rateLimit: 10.5
            burstLimit: 20

  createHttpOrder:
    handler: handler.create
    events:
      - httpApi:
          path: /orders
          method: POST
          throttle:
            rateLimit: 10.5
            burstLimit: 20
```

| Property     | Type    | Requirement                       | Meaning                                                              |
| ------------ | ------- | --------------------------------- | -------------------------------------------------------------------- |
| `rateLimit`  | number  | Required; finite, zero or greater | Target sustained requests per second. Fractional values are allowed. |
| `burstLimit` | integer | Required; finite, zero or greater | Target token-bucket capacity. Fractional values are not allowed.     |

`throttle` is optional, but when supplied it must be an object containing both
properties and no others. Zero is accepted and passed to API Gateway as is, as
the existing usage-plan `throttle` allows; it is not interpreted as disabled or
unlimited. AWS documents no minimum for these fields. There are no Framework-provided limit defaults.
Serverless variables may provide values if they resolve to numbers before
validation. Unresolved CloudFormation intrinsic functions are not supported for
these fields in the initial release.

The string shorthand for either event is unchanged. To set `throttle`, use the
object form.

### Invalid configurations

All of the following must fail packaging and full deployment:

```yaml
throttle: {}
```

```yaml
throttle:
  rateLimit: 10
```

```yaml
throttle:
  rateLimit: -1
  burstLimit: 5.5
```

```yaml
throttle:
  rateLimit: '10'
  burstLimit: 20
  perIp: true
```

## 4. Throttling behavior

The target applies to the selected API stage and route, across its callers; it
does not create a separate bucket per caller. API keys are not required.

API Gateway applies throttles on a **best-effort** basis. The configured values
are targets, not strict ceilings, security boundaries, or cost guarantees.
Clients may receive HTTP 429 responses and should retry with appropriate
backoff. AWS account-level and regional limits also apply.

For REST APIs, the existing `provider.apiGateway.usagePlan.throttle` remains a
separate usage-plan control. Applicable usage-plan, stage-method,
account-level, and AWS regional throttling settings can all affect a request;
one does not disable the others. HTTP APIs do not acquire API-key or usage-plan
support through this feature.

## 5. Routes and stages

### REST API (`http`)

- A route is an API Gateway resource path and HTTP method.
- Apply the throttle to the stage selected by the existing REST compiler,
  including `provider.apiGateway.stage` when configured.
- Use the compiler's existing path and method normalization. For example,
  `orders`, `/orders/`, and method spellings `post` and `POST` identify the
  same method.
- Distinct methods on a path have independent settings.
- Support root, nested, path-parameter, and greedy paths.
- A generated CORS preflight `OPTIONS` method does not inherit the throttle of
  another method. An explicitly declared `OPTIONS` method may have its own
  throttle if it does not conflict with generated preflight.

### HTTP API (`httpApi`)

- A route is the route key produced by the existing HTTP API compiler, such as
  `POST /orders` or `GET /orders/{id}`. Do not apply REST path encoding to it.
- Apply the throttle to the Framework-created `$default` stage. This is the
  **stage name**, not necessarily the route key.
- Follow existing HTTP API path and method rules. Distinct methods on a path
  have independent settings.
- Support root, nested, path-parameter, and greedy paths.
- Automatically handled CORS preflight requests do not inherit an individual
  application route's throttle.

### Catch-all routes

Catch-all throttling is rejected in the initial release for both API types.
The examples below describe forms considered for a future release; they are
not accepted configuration. Support requires the corresponding live AWS tests
in section 10 and an explicit contract update.

```yaml
functions:
  allMethods:
    handler: handler.allMethods
    events:
      - httpApi:
          path: /orders
          method: '*'
          throttle:
            rateLimit: 10
            burstLimit: 20

  fallback:
    handler: handler.fallback
    events:
      - httpApi:
          path: '*'
          throttle:
            rateLimit: 5
            burstLimit: 10
```

The first maps to `ANY /orders`; the second maps to the `$default` **route**.
Settings for `$default` must not be confused with the stage's
`DefaultRouteSettings`, which are defaults for routes in that stage.

REST `ANY` is also intended to be supported if AWS behavior is verified.
Catch-all settings apply to the API Gateway route or method actually selected;
they must not be described as limits on separately declared, more-specific
routes. For any catch-all form that cannot be implemented and verified
reliably, fail with an actionable error rather than accepting and ignoring it.

## 6. Validation and errors

Schema validation must describe the contract in section 3 for both event types.
Runtime validation must also prevent invalid or unsupported throttles from
being deployed when `configValidationMode` is `warn` or `off`.

Errors must identify the event type, function, route, and offending property
where available, and explain how to fix the configuration. Validate before
creating or updating cloud resources.

Reject:

- Invalid `throttle` shape, missing properties, unknown properties, strings,
  booleans, nulls, non-finite numbers, negative values, and fractional
  burst limits.
- Duplicate normalized route definitions involving throttling, even when both
  definitions use the same limits. Include enough context to identify both
  definitions. Do not silently select one.
- An explicit REST `OPTIONS` method conflicting with generated preflight.
- A throttled REST event when `provider.apiGateway.restApiId` is set.
- A throttled HTTP API event when `provider.httpApi.id` is set.
- Unsupported or unverified catch-all forms.
- Conflicting configuration for the same stage and route where the conflict is
  visible to the Framework.
- More throttled REST routes than the ownership stage variable can record
  within API Gateway's 512-character value limit.

External API errors must explain that the API's stage is not owned by this
service and that its owner must configure throttling. Existing services using
external APIs without this option must behave as before.

## 7. Infrastructure mapping

### REST API: existing stage management

The current implementation puts `StageDescription.MethodSettings` on each new
`AWS::ApiGateway::Deployment`. Supplied CloudFormation events show a real
sample deployment failed with `StageDescription cannot be specified when stage
referenced by StageName already exists`. The supplied packaged deployment
contains both `StageName` and `StageDescription.MethodSettings`. Treat this
mapping as incompatible with an existing stage, not as a candidate for release.

The supplied snapshots also show that the stack-owned REST stage was pointing
to its previous deployment and had no method overrides at capture time. In an
earlier failed attempt, supplied CloudTrail records show HTTP route settings
were applied and then restored to their previous health-only configuration.
These observations do not establish the current HTTP stage state or prove
every failed deployment rolls back identically.

**Selected mechanism:** the deployment resource no longer carries
`StageDescription`. The stack carries a Framework custom resource,
`CustomApiGatewayRouteThrottles` (`Custom::ApiGatewayRouteThrottles`), that
applies the REST route throttles to the stack-owned stage during the stack
update
([`rest-route-throttles.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/api-gateway/lib/rest-route-throttles.js)
compiles it; its handler is
[`api-gateway-route-throttles`](../../packages/serverless/lib/plugins/aws/custom-resources/resources/api-gateway-route-throttles/handler.js)):

```yaml
CustomApiGatewayRouteThrottles:
  Type: Custom::ApiGatewayRouteThrottles
  DependsOn: [ApiGatewayDeployment<instanceId>]
  Properties:
    ServiceToken: { 'Fn::GetAtt': [<handler function>, Arn] }
    RestApiId: { Ref: ApiGatewayRestApi }
    StageName: <provider.apiGateway.stage or the service stage>
    Throttles:
      - { Method: POST, ResourcePath: /orders, RateLimit: 10.5, BurstLimit: 20 }
    StageSettings:
      { MetricsEnabled: true, LoggingLevel: INFO, DataTraceEnabled: true }
```

- The resource exists only when the service throttles a REST route. It
  `DependsOn` the deployment, so the stage exists and serves the new
  deployment before throttles are applied, and on the account CloudWatch role
  custom resource when the service has one, because route logging needs that
  role. The handler function runs with the Framework's custom resource role
  or with `provider.iam.deploymentRole`. With the Framework's role, a separate
  `AWS::IAM::Policy` (`CustomApiGatewayRouteThrottlesPolicy`) grants
  `apigateway:GET` and `apigateway:PATCH` on API Gateway stages (any stage, so
  the delete of a replaced resource can still reach its old stage), and the
  resource depends on it. A statement on the shared role would be removed
  during the update that drops the resource, including a `serverless rollback`
  to a template without it, while the resource is deleted only in the cleanup
  phase; the dependency makes CloudFormation delete the resource first.
- Desired throttles are the resource properties, so a packaged deployment
  carries them in its template.
- Ownership is the stage variable `slsManagedRouteThrottles`: a base64url JSON
  list of route IDs such as `POST /orders`, written in the same `UpdateStage`
  request as the method settings. It therefore records what was applied, not
  what CloudFormation requested: a failed request changes neither, a rollback
  update makes the stage match the earlier properties, and the delete that
  follows a failed create removes nothing. `OldResourceProperties`, which hold
  the failed properties during a rollback, are not used. API Gateway caps a
  stage variable value at 512 characters, so packaging fails when the encoded
  list of configured routes would exceed it; an unreadable value fails the
  resource with instructions.
- The physical ID is `<restApiId>/<stageName>`. A different API or stage is a
  new physical resource, and CloudFormation deletes the old one, with its own
  properties, in the cleanup phase.
- A configured route gets its own method setting, with the stage-wide values
  copied onto it so the route keeps them, plus `throttling/rateLimit` and
  `throttling/burstLimit`. The stage-wide values are the ones the service
  configures (`StageSettings`: `provider.apiGateway.metrics` and
  `provider.logs.restApi`, mapped as the post-deploy stage update maps them to
  `*/*`), and otherwise the stage's current `*/*` values. Passing the
  configured ones matters because the post-deploy update changes `*/*` only
  after the stack update. Stage-wide caching values are copied onto `GET`
  routes only: AWS applies stage-wide caching to `GET` methods only, and an
  explicit `caching/enabled` would cache any method. A managed non-`GET`
  setting with caching enabled is switched off. New settings use `~1`-encoded
  keys (`~1orders~1{id}/POST`; the root is `~1/GET`). Existing settings are
  patched by their exact `GetStage` key.
- A route that was managed and is no longer configured has its whole method
  setting removed by its exact `GetStage` key, falling back to `*/*`. AWS
  documents `remove` of an entry only for duplicates, and individual
  throttling fields support `replace` but not `remove`.
- A configured route with an existing method setting the Framework does not
  own fails the resource, and CloudFormation rolls back the stack update,
  instead of taking over that setting. Duplicate keys for a configured or
  managed route also fail; duplicates for other routes are left alone.
- All changes go in one `UpdateStage` request, so a failed request changes
  nothing. A delete whose API or stage no longer exists succeeds.
- When the last throttle is removed, the resource leaves the template, and
  CloudFormation would delete it in the cleanup phase, where a failure does
  not roll the update back. To avoid that, `serverless deploy` reads the
  deployed template (`GetTemplate`, already used for the deployment bucket)
  before change detection. If the deployed resource lists throttles, the
  deployment keeps the resource with an empty `Throttles` list, so the removal
  is an update that rolls back on failure; the next deployment drops the
  empty resource, whose delete makes no AWS request (its permission may
  already be gone). If the template cannot be read, the deployment warns and
  continues without it.

An earlier implementation reconciled throttles with the same planning after
CloudFormation finished. It was replaced because a deployment
could overwrite a newer one's limits while waiting, `serverless rollback` did
not restore throttles, and a failed cleanup could be reported as a warning
while the old limit stayed active.

Manual testing on a real project exercised adding and removing method settings
by key across repeated deployments. The automated live tests must still
confirm the root key encoding and the values AWS initializes on a new method
setting beyond those copied.

Do not introduce a separate `AWS::ApiGateway::Stage` for existing services
without a separately reviewed migration: stage ownership and replacement can
change deployment behavior.

### HTTP API: proposed CloudFormation mapping

For `POST /orders`, add to the existing `AWS::ApiGatewayV2::Stage`:

```yaml
RouteSettings:
  'POST /orders':
    ThrottlingRateLimit: 10.5
    ThrottlingBurstLimit: 20
```

Build the map using the same normalized keys as the compiled
`AWS::ApiGatewayV2::Route` resources. Preserve the existing stage's
`DefaultRouteSettings`, auto-deployment, access logging, and tags. If supported
after verification, the catch-all route uses the key `$default`, not `*`.
Custom `RouteSettings` under `resources.Resources` are deep-merged into the
stage, so entries for other routes are kept alongside the throttles. Packaging
fails when custom `RouteSettings` would replace or change a throttled route's
entry: any value under `resources.extensions`, which replaces the whole
property, or under `resources.Resources` a `null` or intrinsic value or an entry
for the throttled route itself.
The stage `DependsOn` each throttled route's `AWS::ApiGatewayV2::Route`:
AWS rejects a `RouteSettings` key for a route that does not exist yet, which a
real deployment adding a throttled `POST /` route hit before this dependency.
A redeployment with the dependency then succeeded with `POST /` throttled.
Verify creation ordering and updates against AWS; do not assume that template
serialization alone proves the setting is effective.

## 8. Deployment, ownership, and compatibility

The feature is complete only if the following hold for both API types:

1. **Create:** a full deployment applies both values to each configured route.
2. **Update:** changing either value and deploying updates the effective setting.
3. **Remove:** removing `throttle`, deleting a route, or changing its path or
   method removes the old Framework-managed override; a surviving unconfigured
   route falls back to applicable stage defaults. No stale managed throttle may
   remain.
4. **Packaged deploy:** `serverless package` produces an artifact containing all
   information required to apply the configuration. Deploying that artifact
   must be equivalent to a normal full deployment.
5. **Preservation:** enabling, updating, or removing throttling must not reset
   unrelated logging, metrics, tracing, tags, or other stage settings.
6. **Failure:** invalid input fails before cloud changes. AWS or CloudFormation
   failures are reported, not silently ignored. Verify and document what remains
   deployed after a failed update and how to recover.
7. **No opt-in:** configurations without `throttle` retain their existing
   generated resources and behavior, except that existing REST stage updates
   must target the stack-owned API or fail safely rather than update a
   same-name API.

The service owns only the throttling settings it manages. Another stack, plugin,
or manual operation must not independently manage the same route's throttle.
Detect conflicts available to the Framework and fail with a useful message.
Because CloudFormation may manage a whole settings collection, preservation of
unrelated externally managed entries is a release gate, not an assumption.

If the proposed mapping cannot satisfy these requirements, select a different
implementation before release. In particular, an SDK-only patch of currently
declared routes is insufficient: it cannot by itself identify and remove stale
settings. Any reconciliation approach needs durable ownership information,
safe removal, packaged-deployment support, and explicit failure and recovery
semantics.

For REST stage mutations, identify the API by the physical resource owned by the
target stack and the configured API Gateway stage name, not merely by the first
API with a matching name. If the correct API cannot be resolved unambiguously,
fail without mutating a stage. When the compiled template has no REST API
resource (for example, plugins that move it to a nested stack), existing
logging, metrics, tracing, and tag updates keep their name lookup, but only a
unique match is used; several matches fail. The stack-owned REST API is the
one an `AWS::ApiGateway::Deployment` references; other REST APIs declared in
`resources` do not affect it. Route throttles reference the stack's API with
`Ref` and need no lookup.
The supplied stack resource listing identifies the owned REST API, while the
API listing shows another API with the same name. The existing stage updater
selects the first name match; this is a plausible explanation for the reported
update to the other API, but the supplied evidence does not establish which
process selected it or prove its cause.

The existing post-deploy updater also manages logging, metrics, tracing, and
tags independently of throttling. Its stage mutations must use the same safe
identity resolution, including when a service has no throttle; otherwise a
throttle fix could still leave a wrong-API update path. Preserve the existing
external API boundary and other behavior apart from this identity correction.

REST route throttles are applied inside the stack update, so CloudFormation's
semantics apply to them:

- **Concurrency:** CloudFormation runs one update of a stack at a time, so
  deployments of the same stage cannot interleave their throttle changes.
- **Rollback:** a failed stack update rolls the throttles back with the rest
  of the stack, and `serverless rollback` restores the throttles of the
  deployment it rolls back to.
- **Failure:** a failed throttle change fails the stack update and rolls back
  the whole deployment, functions included; nothing reports success while an
  old limit stays active. After fixing the cause, the same deployment retries.

## 9. Implementation touchpoints

- REST event schema and route validation:
  [`api-gateway/index.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/api-gateway/index.js)
  and
  [`validate.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/api-gateway/lib/validate.js).
- REST deployment and existing stage updates:
  [`deployment.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/api-gateway/lib/deployment.js)
  and
  [`update-stage.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/api-gateway/lib/hack/update-stage.js).
- REST route throttles custom resource: compiled by
  [`rest-route-throttles.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/api-gateway/lib/rest-route-throttles.js),
  registered in
  [`custom-resources/index.js`](../../packages/serverless/lib/plugins/aws/custom-resources/index.js),
  with the handler and its planning in
  [`api-gateway-route-throttles`](../../packages/serverless/lib/plugins/aws/custom-resources/resources/api-gateway-route-throttles/).
- HTTP API event schema, route resolution, and stage compilation:
  [`http-api.js`](../../packages/serverless/lib/plugins/aws/package/compile/events/http-api.js).
- User documentation, once implemented:
  [REST API events](../sf/providers/aws/events/apigateway.md),
  [HTTP API events](../sf/providers/aws/events/http-api.md), and the
  [configuration reference](../sf/providers/aws/guide/serverless.yml.md).

Share validation or normalization helpers only where they preserve each
compiler's existing behavior; do not force REST and HTTP route keys into one
representation.

### Remaining release work

Run the live suite in an isolated account. Its tests for ROUTE-11, ROUTE-14,
LIFE-10, LIFE-11, LIFE-16 to LIFE-20, LIFE-24, LIFE-25 and BEH-07 have not yet
run against AWS: an existing unthrottled stage, a same-name decoy API, a
custom resource failure rolling the stack back and its retry, `serverless
rollback`, removal of the last throttle over two deployments, requests with
and without an API key, CORS preflight, and a bounded request burst.

## 10. Testable requirements and acceptance tests

### Test conventions

- **REST** means `http`; **HTTP** means `httpApi`. Unless a row says otherwise,
  run it once for each API type with a Framework-owned API and stage.
- **Unit** tests exercise validation or normalization without AWS. **Package**
  tests inspect the packaged CloudFormation template and any other data needed
  for a packaged deploy. **Live** tests deploy to AWS and inspect the actual
  stage. A row can require more than one test level.
- For package tests, inspect the REST `AWS::ApiGateway::Deployment` and HTTP
  `AWS::ApiGatewayV2::Stage`, as applicable. Assert the exact packaged
  representation of the selected REST mechanism and retain all live lifecycle
  requirements.
- A **stage snapshot** records the target stage name, effective settings for
  each relevant route, and the unrelated settings under test. Compare values,
  not AWS map ordering or an assumed representation of inherited defaults.
- For live removal tests, record a baseline before enabling the throttle; after
  removal verify the route again resolves to that baseline. Also inspect the
  stage's stored method or route settings for the old override. For a deleted
  route, assert no stored entry remains for its old key.
- Each table row defines a requirement and a test. Parameterized cases in a row
  must each run; one test may cover multiple IDs, but every ID must be mapped
  to at least one automated test. Tests should use these IDs in their names or
  describe blocks so coverage is traceable.
- Live tests use unique stacks and stages and clean up in a `finally` block,
  including after a failed assertion. Tests needing eventual consistency use
  bounded retries and fail with the last observed stage snapshot on timeout.

### 10.1 Configuration and validation

| ID     | Level            | Given / action                                                                                                                                                                                                                                                                                                                                         | Required observable result                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CFG-01 | Package          | Configure a route with `rateLimit: 10` and `burstLimit: 20`; package.                                                                                                                                                                                                                                                                                  | Packaging succeeds and the route has exactly those numeric limits in its packaged configuration.                                                                                                                                                                                                                                                                             |
| CFG-02 | Package          | Configure `rateLimit: 10.5` and `burstLimit: 1`, then both limits as `0`; package.                                                                                                                                                                                                                                                                     | Packaging succeeds and retains the values without rounding or string conversion.                                                                                                                                                                                                                                                                                             |
| CFG-03 | Package          | Resolve both values from Serverless variables to numbers; package.                                                                                                                                                                                                                                                                                     | The packaged route contains the resolved numeric values.                                                                                                                                                                                                                                                                                                                     |
| CFG-04 | Unit             | Omit `throttle` from an object event and use each event's existing string shorthand.                                                                                                                                                                                                                                                                   | Both forms remain valid; no throttle object is synthesized.                                                                                                                                                                                                                                                                                                                  |
| CFG-05 | Unit             | Parameterize `throttle` as `null`, `false`, `true`, `0`, a string, and an array.                                                                                                                                                                                                                                                                       | Each case fails validation instead of producing stage settings.                                                                                                                                                                                                                                                                                                              |
| CFG-06 | Unit             | Test `{}`, an object with only `rateLimit`, and an object with only `burstLimit`.                                                                                                                                                                                                                                                                      | Each case fails and identifies the missing property or properties.                                                                                                                                                                                                                                                                                                           |
| CFG-07 | Unit             | Supply both valid values plus `perIp: true`.                                                                                                                                                                                                                                                                                                           | Validation fails and identifies the unknown property.                                                                                                                                                                                                                                                                                                                        |
| CFG-08 | Unit             | For each field independently use `null`, a numeric string, a boolean, a negative number, `NaN`, positive infinity, and negative infinity; keep the other field valid.                                                                                                                                                                                  | Every case fails and identifies the invalid field. Inject non-finite values directly into the validation fixture if YAML cannot represent them.                                                                                                                                                                                                                              |
| CFG-09 | Unit             | Set `burstLimit` to `1.5` with a valid rate.                                                                                                                                                                                                                                                                                                           | Validation fails and identifies `burstLimit`; fractional rates remain valid under CFG-02.                                                                                                                                                                                                                                                                                    |
| CFG-10 | Unit             | Supply a CloudFormation intrinsic object as either limit.                                                                                                                                                                                                                                                                                              | Each case fails before deployment; an unresolved object is not serialized as a limit.                                                                                                                                                                                                                                                                                        |
| CFG-11 | Unit and package | Repeat missing-field, unknown-field, invalid-number, and external-API cases with `configValidationMode: error`, `warn`, and `off`.                                                                                                                                                                                                                     | Packaging fails in every mode; no invalid throttle reaches the deployment artifact.                                                                                                                                                                                                                                                                                          |
| CFG-12 | Unit             | Submit a malformed throttle on a named function and route.                                                                                                                                                                                                                                                                                             | The error identifies the event type, function, route, and offending property where available, and tells the user what to correct.                                                                                                                                                                                                                                            |
| CFG-13 | Package          | Define two events whose normalized route and method collide, or whose paths compile to the same REST resource or method logical ID (for example `foo_bar` and `foobar`, a colliding ancestor, or `GET /` and `GET _`), with throttle on one or both; test equal and different throttle values.                                                         | Packaging fails and identifies both conflicting definitions; neither silently wins. Routes that share a real ancestor or path, and a root route beside a path whose ID matches the root but whose method differs (`GET /` with `POST _`), remain valid.                                                                                                                      |
| CFG-14 | Package          | Supply a throttled REST event with `provider.apiGateway.restApiId` and its required root resource ID.                                                                                                                                                                                                                                                  | Packaging fails with an explanation that the stage is externally managed and must be configured by its owner.                                                                                                                                                                                                                                                                |
| CFG-15 | Package          | Supply a throttled HTTP event with `provider.httpApi.id`.                                                                                                                                                                                                                                                                                              | Packaging fails with the same ownership guidance.                                                                                                                                                                                                                                                                                                                            |
| CFG-16 | Package          | Use each external API configuration without `throttle`.                                                                                                                                                                                                                                                                                                | Packaging retains the pre-feature external API behavior; no new throttling validation error occurs.                                                                                                                                                                                                                                                                          |
| CFG-17 | Unit and package | REST: apply a throttle to a route whose stage already has a method setting the Framework does not manage. HTTP: supply custom stage `RouteSettings` under `resources.extensions`, or under `resources.Resources` as `null`, an intrinsic, or an entry for the throttled route; separately, supply `resources.Resources` entries for other routes only. | REST: the custom resource fails identifying the route, changes no stage setting, and CloudFormation rolls back the stack update; an unreadable ownership record fails the same way. HTTP: packaging fails with a conflict error identifying the route. Neither silently chooses a setting. `resources.Resources` entries for other routes are merged alongside the throttle. |
| CFG-18 | Package          | Give an explicitly declared REST `OPTIONS` event a throttle on a path where CORS also generates preflight.                                                                                                                                                                                                                                             | Packaging fails with a route-specific conflict error before AWS resources change.                                                                                                                                                                                                                                                                                            |
| CFG-19 | Package          | Supply an unsupported catch-all form selected for rejection under section 10.5.                                                                                                                                                                                                                                                                        | Packaging fails with the event type and route, and explains that this throttled catch-all is unsupported.                                                                                                                                                                                                                                                                    |
| CFG-20 | Package and unit | Configure more throttled REST routes than the encoded ownership stage variable can hold in 512 characters.                                                                                                                                                                                                                                             | Packaging fails with `API_GATEWAY_THROTTLE_OWNERSHIP_TOO_LARGE` before deployment, and the custom resource refuses such a list.                                                                                                                                                                                                                                              |

### 10.2 Route selection and packaged output

| ID       | Level            | Given / action                                                                                     | Required observable result                                                                                                                                                                       |
| -------- | ---------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ROUTE-01 | Package          | Configure REST `POST orders` with `(10.5, 20)`.                                                    | The deployable artifact identifies exactly that method and both values using the selected mechanism; it has no stage-wide wildcard throttle or deployment `StageDescription`.                    |
| ROUTE-02 | Package          | Configure HTTP `post /orders` with `(10.5, 20)`.                                                   | The stage has `RouteSettings['POST /orders']` with numeric rate `10.5` and burst `20`; it does not use a REST-encoded path.                                                                      |
| ROUTE-03 | Package          | Configure throttled root, nested, parameterized, and greedy paths.                                 | Each configured route has one distinct setting referring to its own compiled route. Assert the exact encoding required by the selected REST operation; HTTP uses the actual compiled route keys. |
| ROUTE-04 | Package          | Configure REST paths `orders` and `/orders/` in separate fixtures, with methods `post` and `POST`. | Both fixtures produce the same normalized REST method-setting key and values.                                                                                                                    |
| ROUTE-05 | Package          | Configure HTTP method `post` on `/orders`.                                                         | The setting key is `POST /orders`, identical to the compiled HTTP route key.                                                                                                                     |
| ROUTE-06 | Package          | Configure `GET` and `POST` on the same path with `(10, 20)` and `(30, 40)`.                        | Two distinct settings contain the corresponding values; neither method receives the other's values.                                                                                              |
| ROUTE-07 | Package          | Configure one throttled route and one different unthrottled route.                                 | Only the configured route receives a route-specific throttle; no default or wildcard throttle is introduced.                                                                                     |
| ROUTE-08 | Package          | In one service define a throttled REST route and a throttled HTTP route with different limits.     | Each API's own stage configuration contains only its corresponding route and values.                                                                                                             |
| ROUTE-09 | Package          | Enable REST CORS on a throttled `GET` route.                                                       | The generated `OPTIONS` method has no method-specific throttle from `GET`.                                                                                                                       |
| ROUTE-10 | Package          | Define a REST `OPTIONS` event with a throttle and no generated preflight for that path.            | The packaged setting targets `OPTIONS` and contains the specified values.                                                                                                                        |
| ROUTE-11 | Package and live | Enable HTTP API CORS and configure a throttled `GET` route.                                        | The `GET` route has its setting; the Framework creates no route-specific `OPTIONS` throttle, and a preflight request is handled by the existing CORS configuration.                              |
| ROUTE-12 | Live             | For REST, set `provider.apiGateway.stage` to a non-default stage name; deploy a throttled route.   | `GetStage` for that configured name reports the route limits; the test does not infer a different stage from the service stage.                                                                  |
| ROUTE-13 | Live             | Deploy a throttled HTTP route.                                                                     | `GetStage` for `$default` reports its limits on the route key; `$default` is not treated as a route key unless the fallback route is configured.                                                 |
| ROUTE-14 | Package and live | Configure throttling on a public route without API keys or a usage plan.                           | No API key or usage-plan resource is introduced for this option; an ordinary request without a key reaches the route.                                                                            |
| ROUTE-15 | Package          | Compile a service without any throttles, including one string-shorthand event.                     | Compare its relevant generated resources with the pre-feature baseline: there are no new route throttle properties, resources, or deployment hooks.                                              |

### 10.3 Deployment lifecycle and ownership

Each lifecycle test starts from a fresh stack unless it explicitly describes a
baseline or update. The AWS stage read is the assertion source, not only the
CloudFormation template.

| ID      | Level            | Given / action                                                                                                                                                                                                                                              | Required observable result                                                                                                                                                                                                                                                                                                                          |
| ------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LIFE-01 | Live             | Deploy one route at rate `10.5`, burst `20`.                                                                                                                                                                                                                | The selected stage reports both values for that route.                                                                                                                                                                                                                                                                                              |
| LIFE-02 | Live             | Deploy `(10, 20)`, then change only the rate to `15` and redeploy.                                                                                                                                                                                          | The route reports `(15, 20)`.                                                                                                                                                                                                                                                                                                                       |
| LIFE-03 | Live             | Deploy `(10, 20)`, then change only the burst to `30` and redeploy.                                                                                                                                                                                         | The route reports `(10, 30)`.                                                                                                                                                                                                                                                                                                                       |
| LIFE-04 | Live             | Record an unthrottled route's baseline; deploy its throttle; remove only `throttle` and redeploy.                                                                                                                                                           | The route again resolves to the recorded baseline and its managed override is absent.                                                                                                                                                                                                                                                               |
| LIFE-05 | Live             | Deploy a throttled route alongside a second route, delete the throttled route, and redeploy.                                                                                                                                                                | No stored setting remains for the deleted route; the second route and its settings remain unchanged.                                                                                                                                                                                                                                                |
| LIFE-06 | Live             | Deploy a throttled route, rename its path while it stays throttled and redeploy; then change only its method and redeploy.                                                                                                                                  | The old key has no stored override; the new key has the configured values.                                                                                                                                                                                                                                                                          |
| LIFE-07 | Package and live | Package a fixture, then deploy the resulting artifact with the packaged-deploy command. Deploy an equivalent fixture normally in a separate stack.                                                                                                          | The artifact is self-sufficient and both stage snapshots contain the same route limits.                                                                                                                                                                                                                                                             |
| LIFE-08 | Live             | Start with logging, metrics, and tags configured; for REST also configure tracing. Record their stage values, then add, change, and remove throttling.                                                                                                      | Those unrelated settings equal their recorded values after each deployment.                                                                                                                                                                                                                                                                         |
| LIFE-09 | Live             | Add an unrelated route-specific stage setting outside the feature, record it, then add, update, and remove a different route's throttle.                                                                                                                    | The unrelated setting remains present and unchanged after each operation. If the selected mechanism cannot preserve it, the feature fails this release gate.                                                                                                                                                                                        |
| LIFE-10 | Package and live | Configure a REST private route, an API key, a usage-plan throttle, and a distinct route throttle.                                                                                                                                                           | The usage-plan resource retains its original limits, the stage reports the route limits, and a request with the configured key reaches the route. No exact enforcement ordering or request count is asserted.                                                                                                                                       |
| LIFE-11 | Unit and live    | After a successful deployment, make the next stack update fail in the route throttles custom resource. Separately, fail a create whose routes include one with a setting made by hand that already carries the configured limits.                           | The command exits unsuccessfully and reports the failure; CloudFormation rolls the stack back, and the stage keeps the previous settings. Inspect and record the actual resulting stage; after removing the cause, redeploying restores the desired settings. The delete that follows the failed create leaves every setting made by hand in place. |
| LIFE-12 | Unit             | Supply invalid throttle input and mock AWS calls during a full deployment attempt.                                                                                                                                                                          | The command fails validation and makes zero AWS create, update, or delete requests.                                                                                                                                                                                                                                                                 |
| LIFE-13 | Package and unit | Package and deploy a previously unconfigured service before and after the feature is present.                                                                                                                                                               | The generated stage and deployment resources are unchanged, there is no route throttles custom resource, and nothing reads or writes route throttles after the stack update.                                                                                                                                                                        |
| LIFE-14 | Live             | Deploy throttles on two routes, remove the throttle from only one, and redeploy.                                                                                                                                                                            | The removed route returns to its baseline while the other route retains both configured limits.                                                                                                                                                                                                                                                     |
| LIFE-15 | Package and live | Exercise two API types in one service with different configured values.                                                                                                                                                                                     | Each deployed stage reports only the settings for its own API; updating one does not change the other.                                                                                                                                                                                                                                              |
| LIFE-16 | Package and live | Deploy a REST service with no route throttles anywhere, then add a throttle to an existing stage and deploy again.                                                                                                                                          | The second deployment adds the custom resource, which applies the limits to the existing stage; there is no deployment `StageDescription`, and the stack's API and configured stage report the new limits.                                                                                                                                          |
| LIFE-17 | Unit and live    | Create a same-name REST API and stage in the same account and region as the stack's API, then deploy with and without a throttle. Separately, declare an unrelated REST API in `resources`.                                                                 | Only the stack-owned API and selected stage change: the custom resource references the stack's API with `Ref`. An ambiguous or unresolvable stack resource fails the post-deploy stage update explicitly without changing either API. A REST API in `resources` that no Framework deployment references does not change which API is stack-owned.   |
| LIFE-18 | Unit and live    | After a deployment fails in the route throttles custom resource and rolls back, remove the cause and repeat the identical deployment. Apply properties to a stage in sequence as CloudFormation does for consecutive and rolled-back updates.               | The retry converges to the desired limits without changing unrelated settings. Each update moves the stage from the previous properties to the new ones, and a rollback update restores the earlier limits.                                                                                                                                         |
| LIFE-19 | Unit and live    | Remove the last managed REST throttle, including when its route or function is also removed, or when no function `http` event remains but the stack still deploys the REST API (for example for `mcp` routes). Delete the resource after its stage is gone. | The custom resource removes the stale managed throttle and leaves unrelated route settings unchanged. A delete whose stage no longer exists succeeds.                                                                                                                                                                                               |
| LIFE-20 | Unit and live    | With two same-name REST APIs, deploy stage logging or metrics with and without route throttling; also exercise an external REST API configuration.                                                                                                          | Existing stage updates target only the stack-owned API in both owned-API cases; the decoy is unchanged. The external API retains its existing ownership boundary. Unresolvable ownership fails safely.                                                                                                                                              |
| LIFE-21 | Unit             | Leave two method settings on the stage whose keys resolve to the same REST route, then deploy with that route configured, previously managed, or neither.                                                                                                   | For a configured or previously managed route, the custom resource fails and identifies the duplicate settings; it changes no stage setting. For any other route, the duplicates are ignored.                                                                                                                                                        |
| LIFE-22 | Unit             | With stage-wide caching enabled, throttle REST `GET`, `POST`, and `ANY` routes.                                                                                                                                                                             | Only the `GET` route's method setting carries the stage-wide caching values; the other routes carry logging and metrics but no caching values, so they stay uncached as before the throttle.                                                                                                                                                        |
| LIFE-23 | Unit             | Start from a managed non-`GET` method setting with caching enabled, then deploy its throttle unchanged.                                                                                                                                                     | Reconciliation sets that route's `caching/enabled` to `false` and changes nothing else.                                                                                                                                                                                                                                                             |
| LIFE-24 | Unit and live    | Deploy without throttles, then throttles A, then B; run `serverless rollback` to A, then to the deployment without throttles. Separately, roll back an update that failed on a route with a setting made by hand.                                           | The stage reports A after the first rollback and no managed throttle or ownership record after the second, the custom resource having kept its permission until it was deleted. The rollback leaves the setting made by hand, which the failed update only named, in place.                                                                         |
| LIFE-25 | Unit and live    | Remove the last REST throttle and deploy twice; also deploy when the deployed template lists no throttles, when the stack does not exist, and when the template cannot be read.                                                                             | The first deployment keeps the custom resource with an empty `Throttles` list and removes the settings and the ownership record; the next drops the resource, whose delete makes no AWS request. Without deployed throttles or a stack nothing is kept, and an unreadable template produces a warning rather than a failure.                        |
| LIFE-26 | Package and unit | Package a throttled REST service and run its post-deploy stage update.                                                                                                                                                                                      | The throttles are applied only by the stack's custom resource, inside the stack update that CloudFormation serializes; the post-deploy stage update makes no route throttle request.                                                                                                                                                                |

### 10.4 Behavior, documentation, and boundaries

| ID     | Level                       | Given / action                                                                                                                           | Required observable result                                                                                                                                                                                      |
| ------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BEH-01 | Package                     | Configure a throttle on a route with an existing authorizer or integration.                                                              | Its generated authorization and integration configuration is unchanged compared with the same fixture without `throttle`.                                                                                       |
| BEH-02 | Package                     | Configure a throttle and compare the REST gateway-response resources and HTTP route integration with the equivalent unthrottled fixture. | The feature adds or changes no custom 429 response or response-mapping configuration.                                                                                                                           |
| BEH-03 | Package                     | Configure one throttled REST and HTTP route alongside WebSocket and ALB events, with and without the throttle.                           | The WebSocket and ALB resources are identical in both cases and carry no throttle settings. Lambda function URLs have no API Gateway stage and need no case.                                                    |
| BEH-04 | Documentation test          | Check the published REST and HTTP event docs after implementation for the agreed contract statements and object examples.                | Each contains both fields and units, stage scope, API-key independence, best-effort behavior, 429s, external API restrictions, and the decided catch-all forms. Review the wording as well as running the test. |
| BEH-05 | Documentation test          | Check the REST event documentation and configuration reference for explicit statements describing the two throttle controls.             | Both state that stage-method throttling is separate from usage-plan throttling and is neither per-client nor guaranteed.                                                                                        |
| BEH-06 | Unit and documentation test | Change only `throttle` and run `deploy function` with stage updates mocked; check both event docs and the configuration reference.       | No stage-update request is made; each document states that a full deployment is required to apply the change.                                                                                                   |
| BEH-07 | Live, diagnostic            | Send a sustained bounded burst to a deployed, low-target route; record statuses and stage settings.                                      | Stage settings equal configured values. Record any 429 responses, but do not require a fixed count or fail solely because no 429 was observed: AWS throttling is best effort.                                   |

BEH-07 is a diagnostic, not proof of a strict ceiling or per-client isolation.
AWS's throttling behavior and hierarchy are documented in the references; tests
must not encode stronger guarantees than AWS provides.

### 10.5 Catch-all release decisions

**Initial release decision: reject all three forms below.** This is a
conservative support boundary, not a claim that AWS cannot apply throttling to
these routes. They remain unsupported until AWS behavior is verified and the
contract is deliberately updated. CFG-19 must exercise each listed form as a
separate parameterized case; the `*` and `ANY` method spellings must each be
covered where both are accepted aliases. The event documentation must state
that these forms are unsupported.

If a future change proposes supporting any form, it must first pass the
corresponding package and live tests below. Do not silently accept a form that
has not passed its live test.
Until then, each CATCH ID is mapped to the CFG-19 case that rejects its form,
and the rows below are the tests to write when support is proposed.

| ID       | Level            | Given / action                                                                                                  | Required observable result if supported                                                                                                                                                                          |
| -------- | ---------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CATCH-01 | Package and live | Configure HTTP `method: '*'` or `method: ANY`, `path: /orders` with `(10, 20)`; deploy alongside `GET /orders`. | The setting key is `ANY /orders`; the stage reports its limits, `POST /orders` selects the `ANY` route, and `GET /orders` selects its own route without inheriting the `ANY` override.                           |
| CATCH-02 | Package and live | Configure HTTP `path: '*'` with `(5, 10)`; deploy alongside `GET /orders`.                                      | The setting key is `$default`, not `*` or `DefaultRouteSettings`; the stage reports its limits, an unmatched route selects `$default`, and `GET /orders` selects its own route without inheriting that override. |
| CATCH-03 | Package and live | Configure a REST `ANY` or `*` method with `(10, 20)`; deploy alongside a specific method at the same path.      | The stage reports a setting for the compiled `ANY` method; requests select their expected methods, and the specific method does not inherit the `ANY` override.                                                  |

Do not require a specific number of 429s to establish route selection. Use
distinct handler responses or equivalent request evidence together with stage
inspection.

## 11. References

- [AWS REST API throttling](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-request-throttling.html)
- [AWS HTTP API throttling](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html)
- [REST deployment method settings](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-apigateway-deployment-methodsetting.html)
- [REST deployment stage description](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-apigateway-deployment-stagedescription.html)
- [REST API Gateway patch operations](https://docs.aws.amazon.com/apigateway/latest/api/patch-operations.html)
- [HTTP API stage](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-apigatewayv2-stage.html)
- [HTTP API route settings](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-apigatewayv2-stage-routesettings.html)
