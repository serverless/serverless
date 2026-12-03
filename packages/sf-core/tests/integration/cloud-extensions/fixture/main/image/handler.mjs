// The image's handler: reads the parameter through the Parameter Store
// extension with the AWS SDK of the base image. Errors are returned, so the
// suite sees their class.
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'

const ssm = new SSMClient({ endpoint: 'http://localhost:5333/parameterstore' })

export const handler = async () => {
  try {
    const { Parameter } = await ssm.send(
      new GetParameterCommand({ Name: process.env.PARAMETER_NAME }),
    )
    return { ok: true, value: Parameter.Value }
  } catch (error) {
    return { ok: false, error: { name: error.name, code: error.code } }
  }
}
