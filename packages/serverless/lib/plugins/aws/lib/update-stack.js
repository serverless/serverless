import getS3EndpointForRegion from '../utils/get-s3-endpoint-for-region.js'
import { log, progress } from '@serverless/util'
import isChangeSetWithoutChanges from '../utils/is-change-set-without-changes.js'
import ServerlessError from '../../../serverless-error.js'

const NO_UPDATE_MESSAGE = 'No updates are to be performed.'

// CloudFormation's answers to a stack operation on a stack that a deployment
// with rollback disabled left in CREATE_FAILED or UPDATE_FAILED: one when the
// new operation has rollback enabled, one when that failed deployment used
// Express mode and the new operation does not
const ROLLBACK_DISABLED_STATE =
  /non-terminal \[(?:CREATE|UPDATE)_FAILED\] state/
const EXPRESS_ROLLBACK_DISABLED_STATE =
  /previous operation that used EXPRESS deployment mode with disable-rollback/

export default {
  /**
   * Explains how to deploy onto a stack that a deployment with rollback
   * disabled left in a failed state. Which settings CloudFormation accepts
   * depends on the mode of that failed deployment, which only the SDK v3
   * model of DescribeStacks returns; when the lookup fails, the hint assumes
   * standard mode.
   */
  async withRollbackDisabledHint(error, stackName) {
    const message = error?.message ?? ''
    let failedInExpressMode = EXPRESS_ROLLBACK_DISABLED_STATE.test(message)
    if (!failedInExpressMode && !ROLLBACK_DISABLED_STATE.test(message)) {
      return error
    }
    if (!failedInExpressMode) {
      try {
        const { Stacks } = await this.provider.request(
          'CloudFormation',
          'describeStacks',
          { StackName: stackName },
          this.provider.getDeploymentConfigRequestOptions(),
        )
        failedInExpressMode = Stacks?.[0]?.DeploymentConfig?.Mode === 'EXPRESS'
      } catch {
        // Best effort: keep the standard-mode hint
      }
    }
    const settings = failedInExpressMode
      ? '"provider.deploymentMode: express" and without "provider.disableRollback: false"'
      : '"provider.disableRollback: true"'
    const hinted = new ServerlessError(
      `${message}\nThe previous deployment failed with rollback disabled, so the stack accepts only a deployment with the same settings until one completes. Deploy again with ${settings}, or run "serverless remove" and deploy again.`,
      'AWS_CLOUDFORMATION_STACK_FAILED_WITH_ROLLBACK_DISABLED',
    )
    // Keep the AWS details of the original error for error reporting
    for (const key of ['providerError', 'statusCode', 'requestId']) {
      if (error?.[key] !== undefined) hinted[key] = error[key]
    }
    return hinted
  },

  async createFallback() {
    this.createLater = false
    progress
      .get('main')
      .notice('Creating AWS CloudFormation stack', { isMainEvent: true })

    const stackName = this.provider.naming.getStackName()
    const compiledTemplateFileName =
      this.provider.naming.getCompiledTemplateS3Suffix()
    const s3Endpoint = getS3EndpointForRegion(this.provider.getRegion())
    const templateUrl = `https://${s3Endpoint}/${this.bucketName}/${this.serverless.service.package.artifactDirectoryName}/${compiledTemplateFileName}`

    let monitorCfData
    if (
      !this.serverless.service.provider.deploymentMethod ||
      this.serverless.service.provider.deploymentMethod === 'direct'
    ) {
      const params = this.getCreateStackParams({
        templateUrl,
      })

      monitorCfData = await this.provider.request(
        'CloudFormation',
        'createStack',
        params,
        this.provider.getStackRequestOptions(),
      )
    } else {
      // Change-set based deployment
      const changeSetName = this.provider.naming.getStackChangeSetName()

      const createChangeSetParams = this.getCreateChangeSetParams({
        changeSetType: 'CREATE',
        templateUrl,
      })

      const executeChangeSetParams = this.getExecuteChangeSetParams()

      // Create new change set
      this.provider.didCreateService = true
      log.info('Creating new change set')
      await this.provider.request(
        'CloudFormation',
        'createChangeSet',
        createChangeSetParams,
        this.provider.getStackRequestOptions(),
      )

      // Wait for changeset to be created
      log.info('Waiting for new change set to be created')
      const changeSetDescription = await this.waitForChangeSetCreation(
        changeSetName,
        stackName,
      )

      // Check if stack has changes
      if (isChangeSetWithoutChanges(changeSetDescription)) {
        // Cleanup changeset when it does not include any changes
        log.info('Created change set does not include any changes, removing it')
        await this.provider.request('CloudFormation', 'deleteChangeSet', {
          StackName: stackName,
          ChangeSetName: changeSetName,
        })
        this.serverless.service.provider.deploymentWithEmptyChangeSet = true
        return false
      }

      log.info('Executing created change set')
      await this.provider.request(
        'CloudFormation',
        'executeChangeSet',
        executeChangeSetParams,
      )
      monitorCfData = changeSetDescription
    }
    await this.monitorStack('create', monitorCfData)
    return true
  },

  async update() {
    const compiledTemplateFileName =
      this.provider.naming.getCompiledTemplateS3Suffix()
    const s3Endpoint = getS3EndpointForRegion(this.provider.getRegion())
    const templateUrl = `https://${s3Endpoint}/${this.bucketName}/${this.serverless.service.package.artifactDirectoryName}/${compiledTemplateFileName}`

    const stackName = this.provider.naming.getStackName()

    let monitorCfData
    if (
      !this.serverless.service.provider.deploymentMethod ||
      this.serverless.service.provider.deploymentMethod === 'direct'
    ) {
      const params = this.getUpdateStackParams({ templateUrl })

      try {
        monitorCfData = await this.provider.request(
          'CloudFormation',
          'updateStack',
          params,
          this.provider.getStackRequestOptions(),
        )
      } catch (e) {
        if (e.message.includes(NO_UPDATE_MESSAGE)) {
          return false
        }
        throw await this.withRollbackDisabledHint(e, stackName)
      }
    } else {
      // Change-set based deployment
      const changeSetName = this.provider.naming.getStackChangeSetName()

      const createChangeSetParams = this.getCreateChangeSetParams({
        changeSetType: 'UPDATE',
        templateUrl,
      })

      const executeChangeSetParams = this.getExecuteChangeSetParams()

      // Ensure that previous change set has been removed
      await this.provider.request('CloudFormation', 'deleteChangeSet', {
        StackName: stackName,
        ChangeSetName: changeSetName,
      })

      // Create new change set
      log.info('Creating new change set')
      try {
        await this.provider.request(
          'CloudFormation',
          'createChangeSet',
          createChangeSetParams,
          this.provider.getStackRequestOptions(),
        )
      } catch (e) {
        throw await this.withRollbackDisabledHint(e, stackName)
      }

      // Wait for changeset to be created
      log.info('Waiting for new change set to be created')
      const changeSetDescription = await this.waitForChangeSetCreation(
        changeSetName,
        stackName,
      )

      // Check if stack has changes
      if (isChangeSetWithoutChanges(changeSetDescription)) {
        // Cleanup changeset when it does not include any changes
        log.info('Created change set does not include any changes, removing it')
        await this.provider.request('CloudFormation', 'deleteChangeSet', {
          StackName: stackName,
          ChangeSetName: changeSetName,
        })
        this.serverless.service.provider.deploymentWithEmptyChangeSet = true
        return false
      }

      log.info('Executing created change set')
      try {
        await this.provider.request(
          'CloudFormation',
          'executeChangeSet',
          executeChangeSetParams,
        )
      } catch (e) {
        // In standard mode CloudFormation accepts the change set and refuses
        // to execute it on a stack left failed with rollback disabled
        throw await this.withRollbackDisabledHint(e, stackName)
      }
      monitorCfData = changeSetDescription
    }

    await this.monitorStack('update', monitorCfData)

    // Policy must have at least one statement, otherwise no updates would be possible at all
    // Stack policy must be set after change set has been executed,
    // as it might reference resources newly added in that change set.
    // Applied only for ChangeSet deployments which is a default method
    if (
      this.serverless.service.provider.deploymentMethod === 'changesets' &&
      this.serverless.service.provider.stackPolicy &&
      Object.keys(this.serverless.service.provider.stackPolicy).length
    ) {
      log.info('Setting stack policy')
      const stackPolicyBody = JSON.stringify({
        Statement: this.serverless.service.provider.stackPolicy,
      })
      await this.provider.request('CloudFormation', 'setStackPolicy', {
        StackName: stackName,
        StackPolicyBody: stackPolicyBody,
      })
    }

    return true
  },

  async updateStack() {
    return Promise.resolve(this).then(() => {
      if (this.createLater) {
        return Promise.resolve(this).then(() => this.createFallback())
      }
      return Promise.resolve(this).then(() => this.update())
    })
  },
}
