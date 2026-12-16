import ServerlessError from '../../../../serverless-error.js'
import isChangeSetWithoutChanges from '../../utils/is-change-set-without-changes.js'
import { log, progress } from '@serverless/util'

const inactiveStateNames = new Set(['REVIEW_IN_PROGRESS'])
// States of a stack whose first deployment failed and rolled back; in Express
// mode the deploy replaces such a stack (see replaceRolledBackStack)
const rolledBackFirstDeploymentStates = new Set([
  'ROLLBACK_IN_PROGRESS',
  'ROLLBACK_COMPLETE',
])

export default {
  async create() {
    // Note: using three dots instead of ellipsis to support non uni-code consoles.
    progress
      .get('main')
      .notice('Creating AWS CloudFormation stack', { isMainEvent: true })
    const stackName = this.provider.naming.getStackName()
    let monitorCfData

    if (
      !this.serverless.service.provider.deploymentMethod ||
      this.serverless.service.provider.deploymentMethod === 'direct'
    ) {
      const params = this.getCreateStackParams({
        templateBody:
          this.serverless.service.provider.coreCloudFormationTemplate,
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
        templateBody:
          this.serverless.service.provider.coreCloudFormationTemplate,
      })

      const executeChangeSetParams = this.getExecuteChangeSetParams()

      // Create new change set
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
        return
      }

      this.provider.didCreateService = true
      log.info('Executing created change set')
      await this.provider.request(
        'CloudFormation',
        'executeChangeSet',
        executeChangeSetParams,
      )
      monitorCfData = changeSetDescription
    }
    await this.monitorStack('create', monitorCfData)
  },

  /**
   * A first deployment that failed with rollback enabled leaves the stack in
   * ROLLBACK_IN_PROGRESS and then ROLLBACK_COMPLETE, where CloudFormation
   * accepts no update. Standard mode avoids those states with
   * OnFailure: DELETE, which Express mode does not accept, so in Express mode
   * the deploy deletes the stack, which never completed a deployment, and
   * creates it again. CloudFormation accepts the delete while the rollback is
   * still in progress.
   */
  async replaceRolledBackStack(stackId) {
    log.info(
      'Deleting the stack left by a failed first deployment, to create it again',
    )
    await this.provider.request(
      'CloudFormation',
      'deleteStack',
      {
        StackName: stackId,
        DeploymentConfig: { Mode: 'EXPRESS' },
        ...(this.provider.getCustomDeploymentRole()
          ? { RoleARN: this.provider.getCustomDeploymentRole() }
          : {}),
      },
      { sdkVersion: 3 },
    )
    await this.monitorStack('delete', { StackId: stackId })
    this.stackStatus = undefined
    this.stackLastUpdatedTime = undefined
    if (!this.provider.isLegacyDeploymentBucketEnabled) {
      this.createLater = true
    }
  },

  async createStack() {
    const stackName = this.provider.naming.getStackName()
    if (
      /^[^a-zA-Z].+|.*[^a-zA-Z0-9-].*/.test(stackName) ||
      stackName.length > 128
    ) {
      const errorMessage = [
        `The stack service name "${stackName}" is not valid. `,
        'A service name should only contain alphanumeric',
        ' (case sensitive) and hyphens. It should start',
        " with an alphabetic character and shouldn't",
        ' exceed 128 characters.',
      ].join('')
      throw new ServerlessError(errorMessage, 'INVALID_STACK_NAME_ERROR')
    }

    return Promise.resolve(this)
      .then(() =>
        this.provider
          .request('CloudFormation', 'describeStacks', { StackName: stackName })
          .then((data) => {
            const shouldCheckStackOutput =
              // check stack output only if acceleration is requested
              this.provider.isS3TransferAccelerationEnabled() &&
              // custom deployment bucket won't generate any output (no check)
              !this.serverless.service.provider.deploymentBucket &&
              !this.globalDeploymentBucketUsed
            if (shouldCheckStackOutput) {
              const isAlreadyAccelerated = data.Stacks[0].Outputs.some(
                (output) =>
                  output.OutputKey === 'ServerlessDeploymentBucketAccelerated',
              )

              if (!isAlreadyAccelerated) {
                log.info('Not using S3 Transfer Acceleration (1st deploy)')
                this.provider.disableTransferAccelerationForCurrentDeploy()
              }
            }

            const stackStatus = data.Stacks[0].StackStatus
            // Read by checkForChanges.
            this.stackStatus = stackStatus
            this.stackLastUpdatedTime =
              data.Stacks[0].LastUpdatedTime ?? data.Stacks[0].CreationTime
            if (inactiveStateNames.has(stackStatus)) {
              const errorMessage = [
                'Service cannot be deployed as the AWS CloudFormation stack ',
                `is in the '${stackStatus}' state. `,
                'This may signal either that stack is currently deployed by a different entity, ',
                'or that the previous deployment failed and was left in an abnormal state, ',
                "in which case you can mitigate the issue by running 'sls remove' command",
              ].join('')
              throw new ServerlessError(
                errorMessage,
                'AWS_CLOUDFORMATION_INACTIVE_STACK',
              )
            }
            if (
              rolledBackFirstDeploymentStates.has(stackStatus) &&
              this.provider.isExpressDeployment()
            ) {
              return this.replaceRolledBackStack(data.Stacks[0].StackId)
            }
            return Promise.resolve('alreadyCreated')
          }),
      )
      .catch((e) => {
        if (e.message.indexOf('does not exist') > -1) {
          this.stackStatus = undefined
          this.stackLastUpdatedTime = undefined
          /**
           * If legacy deployment bucket is enabled, we don't need to set the createLater flag
           * since the ensure-valid-bucket-exists logic will create the stack
           */
          if (!this.provider.isLegacyDeploymentBucketEnabled) {
            this.createLater = true
          }
          return Promise.resolve()
        }
        throw e
      })
  },
}
