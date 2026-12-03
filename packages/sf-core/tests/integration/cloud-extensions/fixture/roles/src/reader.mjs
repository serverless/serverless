// Reads the parameter through the Parameter Store extension with the AWS
// SDK's SSM client, as the docs show; with `direct`, from Parameter Store
// itself, with the function's own role. Errors are returned, so the suite
// sees their class.
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'

const extension = new SSMClient({
  endpoint: 'http://localhost:5333/parameterstore',
})
const direct = new SSMClient({})

export const handler = async (event) => {
  const ssm = event?.direct ? direct : extension
  try {
    const { Parameter } = await ssm.send(
      new GetParameterCommand({ Name: process.env.PARAMETER_NAME }),
    )
    return { ok: true, value: Parameter.Value }
  } catch (error) {
    return { ok: false, error: { name: error.name, code: error.code } }
  }
}
