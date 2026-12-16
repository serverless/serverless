export default {
  getExecuteChangeSetParams() {
    const stackName = this.provider.naming.getStackName()
    const changeSetName = this.provider.naming.getStackChangeSetName()

    const executeChangeSetParams = {
      StackName: stackName,
      ChangeSetName: changeSetName,
    }

    // In Express mode the change set carries the rollback setting, and
    // CloudFormation rejects an execute call that repeats it with another value
    if (
      this.serverless.service.provider.disableRollback &&
      !this.provider.isExpressDeployment()
    ) {
      executeChangeSetParams.DisableRollback =
        this.serverless.service.provider.disableRollback
    }

    return executeChangeSetParams
  },
}
