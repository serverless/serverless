export default {
  getCreateStackParams(options) {
    const params = this.getSharedStackActionParams(options)

    // CloudFormation rejects OnFailure in Express mode, and the rollback
    // setting already travels in DeploymentConfig
    if (this.provider.isExpressDeployment()) return params

    params.OnFailure = 'DELETE'

    if (this.serverless.service.provider.disableRollback) {
      delete params.OnFailure
      params.DisableRollback = this.serverless.service.provider.disableRollback
    }

    return params
  },
}
